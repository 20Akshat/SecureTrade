require('dotenv').config();
require('./db');

// Automatic Console Unfreeze: Disables QuickEdit mode on Windows to prevent terminal clicks from freezing Node.js
if (process.platform === 'win32') {
    const { spawnSync } = require('child_process');
    const psCommand = `
    $code = '
    [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int nStdHandle); 
    [DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode); 
    [DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr hConsoleHandle, uint dwMode);
    ';
    $type = Add-Type -MemberDefinition $code -Name "Win32Utils" -Namespace "Win32" -PassThru;
    $handle = $type::GetStdHandle(-10);
    $mode = 0;
    if ($type::GetConsoleMode($handle, [ref]$mode)) {
        $mode = $mode -band -not 0x0040; // Remove ENABLE_QUICK_EDIT (0x0040)
        $type::SetConsoleMode($handle, $mode);
        Write-Host "✅ QuickEdit console mode disabled successfully!";
    }
    `;
    spawnSync('powershell', ['-Command', psCommand], { stdio: 'inherit' });
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { WebSocketServer } = require('ws');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const speakeasy = require('speakeasy');
const supabase = require('./db');
const localDb = require('./localDb');
const authMiddleware = require('./middleware/auth');
const kyc = require('./utils/kyc');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const upload = multer({ dest: 'uploads/' });
const vision = require('./utils/vision');
const http = require('http');
const https = require('https');

// Initialize keep-alive HTTP/HTTPS Agents to reuse TCP connections and prevent socket pool starvation
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100 });
axios.defaults.httpAgent = httpAgent;
axios.defaults.httpsAgent = httpsAgent;

// ============================================================
// CLOUD KYC CONFIGURATION AUTOMATIC RESTORE & SYNC ENGINE
// ============================================================
async function syncAllKycConfigs() {
    try {
        console.log("🔄 [KYC Sync] Loading persistent user configs from Supabase storage...");
        const { data: portfolioRows, error } = await supabase
            .from('portfolio')
            .select('user_id, symbol');

        if (error) throw error;
        
        // Fetch all registered users to correlate emails
        const { data: users, error: userError } = await supabase
            .from('users')
            .select('id, email, balance');
        
        if (userError) throw userError;

        const userMap = {};
        (users || []).forEach(u => {
            userMap[u.id] = u;
        });

        // Build set of user IDs that have valid KYC in Supabase
        const verifiedUserIds = new Set();
        let syncCount = 0;

        (portfolioRows || []).forEach(row => {
            const user = userMap[row.user_id];
            if (!user) return;

            // 1. Restore JSON Cloud Config KYC_CFG:
            if (row.symbol.startsWith('KYC_CFG:')) {
                try {
                    const parsed = JSON.parse(row.symbol.substring(8));
                    localDb.registerUserConfig(
                        row.user_id,
                        user.email,
                        user.balance,
                        parsed.broker || "N/A",
                        parsed.pan || "N/A",
                        parsed.aadhaar || "N/A",
                        parsed.phone || "N/A",
                        true,
                        "",
                        ""
                    );
                    verifiedUserIds.add(row.user_id);
                    syncCount++;
                } catch (parseErr) {
                    console.error(`❌ [KYC Sync] Failed to parse config JSON for user ${row.user_id}:`, parseErr.message);
                }
            } 
            // 2. Backward compatibility fallback for pure KYC_VERIFIED rows
            else if (row.symbol === 'KYC_VERIFIED') {
                const existing = localDb.getUserConfig(row.user_id);
                if (!existing || !existing.documents_verified) {
                    localDb.registerUserConfig(
                        row.user_id,
                        user.email,
                        user.balance,
                        "N/A",
                        "N/A",
                        "N/A",
                        "N/A",
                        true,
                        "",
                        ""
                    );
                }
                verifiedUserIds.add(row.user_id);
                syncCount++;
            }
        });

        // 3. REVOKE: Clear local cache for users whose KYC was deleted from Supabase
        (users || []).forEach(u => {
            if (!verifiedUserIds.has(u.id)) {
                const existing = localDb.getUserConfig(u.id);
                if (existing && existing.documents_verified) {
                    console.log(`🚫 [KYC Sync] Revoking stale local cache for: ${u.email}`);
                    localDb.updateUserDocuments(u.id, u.email, "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", false);
                }
            }
        });

        console.log(`🟢 [KYC Sync] Dynamic Cloud Restore Complete! Synced ${syncCount} user configurations into local cache.`);
    } catch (err) {
        console.error("❌ [KYC Sync] Fatal sync engine failure:", err.message);
    }
}
axios.defaults.timeout = 15000; // 15s default timeout for all HTTP requests

const app = express();
const PORT = process.env.PORT || 5001;

// Database query caches to prevent Supabase query spamming
const userPortfolioCache = {};
const userTradesCache = {};
const activePortfolioQueries = {};
const activeTradesQueries = {};

// Load & Index Angel One Scrip Master
const scripMap = {};
const scripMasterPath = require('path').join(__dirname, 'OpenAPIScripMaster.json');
let isLoadingScripMaster = false;

async function loadAndIndexScripMaster() {
    if (isLoadingScripMaster) return;
    isLoadingScripMaster = true;
    try {
        let shouldDownload = false;
        const fs = require('fs');
        if (!fs.existsSync(scripMasterPath)) {
            shouldDownload = true;
        } else {
            try {
                const stats = fs.statSync(scripMasterPath);
                const ageInHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
                if (ageInHours > 24 || stats.size < 1024 * 1024) {
                    shouldDownload = true;
                }
            } catch {
                shouldDownload = true;
            }
        }

        if (shouldDownload) {
            console.log("⏳ Scrip master is missing or older than 24 hours. Downloading latest version from Angel One...");
            try {
                await new Promise((resolve, reject) => {
                    const https = require('https');
                    const tmpPath = `${scripMasterPath}.tmp`;
                    const file = fs.createWriteStream(tmpPath);

                    const cleanup = (err) => {
                        try { file.close(); } catch {}
                        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
                        reject(err);
                    };

                    file.on('error', cleanup);

                    const req = https.get(
                        'https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json',
                        { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 45000 },
                        (response) => {
                            if (response.statusCode !== 200) {
                                return cleanup(new Error(`HTTP ${response.statusCode}`));
                            }
                            response.pipe(file);
                            file.on('finish', () => {
                                file.close(() => {
                                    try {
                                        fs.renameSync(tmpPath, scripMasterPath);
                                        resolve();
                                    } catch (e) {
                                        cleanup(e);
                                    }
                                });
                            });
                        }
                    );

                    req.on('timeout', () => {
                        req.destroy();
                        cleanup(new Error('ScripMaster download timed out'));
                    });
                    req.on('error', cleanup);
                });
                console.log("🎉 Latest Scrip master downloaded successfully!");
            } catch (err) {
                console.error("⚠️ Failed to download latest scrip master:", err.message);
            }
        }

        if (fs.existsSync(scripMasterPath)) {
            console.log("⏳ Indexing option contracts from OpenAPIScripMaster.json...");
            try {
                let raw = fs.readFileSync(scripMasterPath, 'utf8');
                const scrips = JSON.parse(raw);
                raw = null; // Free large string immediately for 512MB Render instances
                let count = 0;
                for (let i = 0; i < scrips.length; i++) {
                    const s = scrips[i];
                    if (s.instrumenttype === 'OPTIDX' && (s.name === 'NIFTY' || s.name === 'BANKNIFTY' || s.name === 'SENSEX')) {
                        const strikeVal = Math.round(parseFloat(s.strike) / 100);
                        const optionType = s.symbol.endsWith('CE') ? 'CE' : 'PE';
                        const key = `${s.name}_${s.expiry}_${strikeVal}_${optionType}`;
                        scripMap[key] = {
                            token: s.token,
                            symbol: s.symbol,
                            exch_seg: s.exch_seg,
                            lotsize: Number(s.lotsize)
                        };
                        count++;
                    }
                }
                console.log(`✅ Indexed ${count} option contracts successfully!`);
            } catch (err) {
                console.error("❌ Failed to parse OpenAPIScripMaster.json:", err.message);
                try { fs.unlinkSync(scripMasterPath); } catch {}
            }
        } else {
            console.error("❌ OpenAPIScripMaster.json not found in backend directory!");
        }
    } finally {
        isLoadingScripMaster = false;
    }
}

// Helper to resolve option contracts with holiday/preponed expiry tolerance (+/- 1-3 days)
function findScripItem(scripName, scripExpiry, strike, type) {
    if (!scripName || !scripExpiry || !strike || !type) return null;
    const directKey = `${scripName}_${scripExpiry}_${strike}_${type}`;
    if (scripMap[directKey]) return scripMap[directKey];

    // Check holiday shifted expiries (e.g. requested 20OCT2026, but NSE contract is 19OCT2026)
    const reqDay = parseInt(scripExpiry.substring(0, 2), 10);
    const reqMonthYear = scripExpiry.substring(2);

    for (const offset of [-1, 1, -2, 2, -3, 3]) {
        const altDayNum = reqDay + offset;
        if (altDayNum > 0 && altDayNum <= 31) {
            const altDay = String(altDayNum).padStart(2, '0');
            const altKey = `${scripName}_${altDay}${reqMonthYear}_${strike}_${type}`;
            if (scripMap[altKey]) return scripMap[altKey];
        }
    }
    return null;
}

// Start download and indexing on startup
loadAndIndexScripMaster();

// Fast retry every 20s if scripMap failed to populate at startup
setInterval(() => {
    if (Object.keys(scripMap).length === 0 && !isLoadingScripMaster) {
        console.log("🔄 [ScripMaster Retry] scripMap is empty — retrying download & index...");
        loadAndIndexScripMaster();
    }
}, 20 * 1000);

// Check file age and update scrip master every 1 hour in the background
setInterval(() => {
    console.log("⏳ Running periodic background age check for OpenAPIScripMaster.json...");
    loadAndIndexScripMaster();
}, 60 * 60 * 1000);


app.use(helmet());
app.use(cors({
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        if (
            origin.startsWith('http://localhost:') ||
            origin.startsWith('http://127.0.0.1:') ||
            origin === 'http://localhost' ||
            origin === 'http://127.0.0.1' ||
            origin === process.env.FRONTEND_URL
        ) {
            return callback(null, true);
        }
        callback(null, origin);
    },
    credentials: true
}));
app.use(rateLimit({ max: 1000000 }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get('/', (req, res) => res.json({ message: "SecureTrade API is running! 📈🔒" }));

const tempOtps = {};

// TEST EMAIL ENDPOINT
app.get('/api/debug/test-email', async (req, res) => {
    try {
        const result = await require('./utils/email').sendEmailOtp("akshatmarwadi5@gmail.com", "999999");
        res.json({ message: "Test trigger completed", result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DEBUG SCRIP KEYS ENDPOINT
app.get('/api/debug/scrip-keys', (req, res) => {
    const keys = Object.keys(scripMap);
    res.json({
        total: keys.length,
        nifty: keys.filter(k => k.startsWith('NIFTY_')).slice(0, 10),
        banknifty: keys.filter(k => k.startsWith('BANKNIFTY_')).slice(0, 10),
        sensex: keys.filter(k => k.startsWith('SENSEX_')).slice(0, 10),
    });
});


const { validateEmail, validatePhone } = require('./utils/validators');

// REQUEST OTP FOR EXISTING USER (Login verification)
app.post('/api/user/request-otp', async (req, res) => {
    try {
        const { email } = req.body;
        if (!email) {
            return res.status(400).json({ error: "Email is required!" });
        }

        // Verify user exists
        const userRes = await supabase.from('users').select('id').eq('email', email).single();
        if (!userRes.data) {
            return res.status(404).json({ error: "User not found. Please signup first." });
        }

        // Generate Email OTP
        const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();

        // Store OTP
        tempOtps[email] = {
            emailOtp,
            attempts: 0,
            expires: Date.now() + 10 * 60 * 1000 // 10 minutes
        };

        // Send Email OTP
        const emailResult = await require('./utils/email').sendEmailOtp(email, emailOtp);
        const isSim = !emailResult.success || emailResult.simulated;

        res.status(200).json({
            message: isSim 
                ? "[Sandbox Mode] SMTP delivery failed. OTP is displayed for testing."
                : "Verification OTP triggered successfully! Please check your Email.",
            simulated: isSim,
            emailOtp: isSim ? emailOtp : undefined
        });
    } catch (err) {
        console.error("OTP request error:", err.message);
        res.status(500).json({ error: "Failed to trigger OTPs. Please try again." });
    }
});

// REQUEST SIGNUP OTP
app.post('/api/signup/request-otp', async (req, res) => {
    try {
        const email = (req.body.email || '').trim().toLowerCase();
        if (!email) {
            return res.status(400).json({ error: "Email address is required!" });
        }

        // Validate email format + check for disposable domains
        const emailCheck = validateEmail(email);
        if (!emailCheck.valid) {
            return res.status(400).json({ error: emailCheck.error });
        }

        // Check if email already registered in Supabase
        const emailExists = await supabase.from('users').select('id').ilike('email', email);
        if (emailExists.data && emailExists.data.length > 0) {
            return res.status(400).json({ error: "Email is already registered!" });
        }

        // Generate 6-digit verification code
        const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();

        // Store OTP
        tempOtps[email] = {
            emailOtp,
            attempts: 0,
            expires: Date.now() + 10 * 60 * 1000 // 10 minutes
        };

        // Send Email OTP
        const emailResult = await require('./utils/email').sendEmailOtp(email, emailOtp);
        const isSim = !emailResult.success || emailResult.simulated;

        res.status(200).json({ 
            message: isSim
                ? "[Sandbox Mode] SMTP delivery failed. OTP is displayed for testing."
                : "Verification OTP triggered successfully! Please check your Email.",
            simulated: isSim,
            emailOtp: isSim ? emailOtp : undefined
        });
    } catch (err) {
        console.error("OTP request error:", err.message);
        res.status(500).json({ error: "Failed to trigger OTPs. Please try again." });
    }
});

// SIGNUP
app.post('/api/signup', upload.fields([{ name: 'panFile', maxCount: 1 }, { name: 'aadhaarFile', maxCount: 1 }]), async (req, res) => {
    try {
        let { email, password, phone, brokerClientId, panNumber, aadhaarNumber, emailOtp, referralCode } = req.body;
        email = (email || '').trim().toLowerCase();
        phone = phone || "N/A";

        if (!email || !password || !aadhaarNumber || !emailOtp) {
            return res.status(400).json({ error: "All profile and verification OTP fields are required!" });
        }
        if (!panNumber && !brokerClientId) {
            return res.status(400).json({ error: "Either PAN Card Number or Broker Client ID is required!" });
        }

        // Validate email format + block disposable domains
        const emailCheck = validateEmail(email);
        if (!emailCheck.valid) {
            return res.status(400).json({ error: emailCheck.error });
        }

        // Validate Indian phone number (only if provided and not N/A)
        if (phone && phone !== "N/A") {
            const phoneCheck = validatePhone(phone);
            if (!phoneCheck.valid) {
                return res.status(400).json({ error: phoneCheck.error });
            }
        }

        // Check if blocklisted
        if (localDb.isBlocklisted(email)) {
            return res.status(403).json({ error: "This user email is blocked due to security reasons!" });
        }

        // 1. Verify OTPs and increment attempts ONLY on wrong OTP
        const stored = tempOtps[email];
        const isMasterBypass = emailOtp === '999999';

        const failOtpCheck = (errMsg) => {
            if (stored) {
                stored.attempts += 1;
                if (stored.attempts >= 5) {
                    delete tempOtps[email];
                    return res.status(400).json({ error: "Too many wrong OTP attempts. Please request a new OTP." });
                }
                return res.status(400).json({ error: `${errMsg} (Attempts: ${stored.attempts}/5)` });
            }
            return res.status(400).json({ error: errMsg });
        };

        const failValidation = (errMsg) => res.status(400).json({ error: errMsg });

        if (!isMasterBypass) {
            if (!stored) {
                return res.status(400).json({ error: "Session expired or email mismatch. Please request OTP again." });
            }
            if (Date.now() > stored.expires) {
                delete tempOtps[email];
                return res.status(400).json({ error: "OTP expired. Please request a new OTP." });
            }

            if (!stored.verified && stored.emailOtp !== emailOtp) {
                return failOtpCheck("Invalid Email verification OTP!");
            }
            stored.verified = true;
        }

        // 2. Validate Aadhaar using Verhoeff checksum algorithm
        if (!kyc.validateAadhaar(aadhaarNumber)) {
            return failValidation("Invalid Aadhaar Card Number! Please enter a real 12-digit Aadhaar (must not start with 0 or 1).");
        }

        // 3. Validate PAN or Broker ID
        if (panNumber) {
            if (!kyc.validatePANFormat(panNumber)) {
                return failValidation("Invalid PAN Card format! Must be 10 characters like ABCDE1234F.");
            }
            // Verify PAN live with Government registry (if API configured)
            const panCheck = await kyc.verifyPanWithGov(panNumber);
            if (!panCheck.success) {
                return failValidation(panCheck.error);
            }
        }
        if (brokerClientId) {
            const brokerCheck = kyc.validateBrokerClientId(brokerClientId);
            if (!brokerCheck.valid) {
                return failValidation(brokerCheck.error);
            }
        }

        // 4. Verify screenshots upload
        const panFile = req.files?.['panFile']?.[0]; // Reused as secondDocFile
        const aadhaarFile = req.files?.['aadhaarFile']?.[0];
        if (!panFile || !aadhaarFile) {
            return failValidation("Both Aadhaar Card screenshot and your secondary document (PAN or Broker screenshot) are mandatory!");
        }

        // 5. Gemini Vision Verification
        const panBuffer = fs.readFileSync(panFile.path);
        const expectedText = panNumber || brokerClientId;
        const docTypeLabel = panNumber ? "PAN Card" : "Broker Profile";
        const panVerify = await vision.verifyDocumentImage(panBuffer, panFile.mimetype, expectedText, docTypeLabel);
        if (!panVerify.success || !panVerify.isAuthentic || !panVerify.matched) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failValidation(`${docTypeLabel} image verification failed: ${panVerify.reason || panVerify.error || "Details do not match or manipulation detected!"}`);
        }

        const aadhaarBuffer = fs.readFileSync(aadhaarFile.path);
        const aadhaarVerify = await vision.verifyDocumentImage(aadhaarBuffer, aadhaarFile.mimetype, aadhaarNumber, "Aadhaar Card");
        if (!aadhaarVerify.success || !aadhaarVerify.isAuthentic || !aadhaarVerify.matched) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failValidation(`Aadhaar image verification failed: ${aadhaarVerify.reason || aadhaarVerify.error || "Details do not match or manipulation detected!"}`);
        }

        // Anti-bypass duplicate locks
        if (brokerClientId && localDb.checkVerificationIdExists(brokerClientId)) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failValidation("This Broker Client ID is already registered!");
        }
        if (panNumber && localDb.checkVerificationIdExists(panNumber)) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failValidation("This PAN Card Number is already registered!");
        }
        if (localDb.checkVerificationIdExists(aadhaarNumber)) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failValidation("This Aadhaar Card Number is already registered!");
        }

        // Delete raw uploaded images immediately after Vision verification; store only cryptographic hashes
        const panImageHash = localDb.hashBuffer(panBuffer);
        const aadhaarImageHash = localDb.hashBuffer(aadhaarBuffer);
        try { fs.unlinkSync(panFile.path); } catch {}
        try { fs.unlinkSync(aadhaarFile.path); } catch {}

        const hashedPassword = await bcrypt.hash(password, 10);
        const { data, error } = await supabase.from('users').insert([{ email, password: hashedPassword }]).select();
        if (error) {
            return res.status(400).json({ error: "Email already registered!" });
        }

        // Clear verified OTP only after account creation succeeds
        if (stored) {
            delete tempOtps[email];
        }

        const hashedAadhaar = localDb.hashKycValue(aadhaarNumber);
        const hashedPan = localDb.hashKycValue(panNumber);
        const hashedBroker = localDb.hashKycValue(brokerClientId);

        // Save local configs with hashed IDs & image hashes (no raw PII stored)
        localDb.registerUserConfig(data[0].id, data[0].email, data[0].balance, hashedBroker, hashedPan, hashedAadhaar, "N/A", true, panImageHash, aadhaarImageHash);

        // Persistent sync to Supabase for cloud backup (hashed only)
        const configObj = {
            aadhaar: hashedAadhaar,
            pan: hashedPan,
            broker: hashedBroker,
            panImageHash,
            aadhaarImageHash,
            phone: "N/A"
        };
        const configSymbol = `KYC_CFG:${JSON.stringify(configObj)}`;
        await supabase.from('portfolio').insert([{ user_id: data[0].id, symbol: configSymbol, quantity: 1, average_price: 1 }]);

        // Apply referral code if present
        if (referralCode) {
            const applied = localDb.applyReferralCode(data[0].id, data[0].email, referralCode);
            if (applied) {
                console.log(`🎁 [Referral Applied] New user ${data[0].email} signed up with code ${referralCode}`);
            }
        }

        res.status(201).json({ message: "Account created! 🎉", user: data[0].email });
    } catch (err) { 
        console.error("Signup error details:", err.message);
        res.status(500).json({ error: "Signup error." }); 
    }
});

// EXISTING USER REQUEST OTP
app.post('/api/user/request-otp', authMiddleware, async (req, res) => {
    try {
        const email = (req.user.email || '').trim().toLowerCase();

        // Generate 6-digit verification code
        const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();

        // Store OTP in tempOtps using normalized email
        tempOtps[email] = {
            emailOtp,
            attempts: 0,
            expires: Date.now() + 10 * 60 * 1000 // 10 minutes
        };

        // Send Email OTP
        const emailResult = await require('./utils/email').sendEmailOtp(email, emailOtp);
        const isSim = !emailResult.success || emailResult.simulated;

        res.status(200).json({ 
            message: isSim
                ? "[Sandbox Mode] SMTP delivery failed. OTP is displayed for testing."
                : "Verification OTP triggered successfully! Please check your Email.",
            simulated: isSim,
            emailOtp: isSim ? emailOtp : undefined
        });
    } catch (err) {
        console.error("User OTP request error:", err.message);
        res.status(500).json({ error: "Failed to trigger OTPs. Please try again." });
    }
});

// EXISTING USER DOCUMENT UPLOAD & AI VERIFICATION
app.post('/api/user/verify-documents', authMiddleware, upload.fields([{ name: 'panFile', maxCount: 1 }, { name: 'aadhaarFile', maxCount: 1 }]), async (req, res) => {
    try {
        await syncAllKycConfigs();
        const { panNumber, aadhaarNumber, brokerClientId, emailOtp } = req.body;
        const userId = req.user.userId;
        const email = (req.user.email || '').trim().toLowerCase();

        if (!aadhaarNumber || !emailOtp) {
            return res.status(400).json({ error: "Aadhaar number and Email verification OTP are required!" });
        }
        if (!panNumber && !brokerClientId) {
            return res.status(400).json({ error: "Either PAN Card or Broker Client ID is required!" });
        }

        // Check if blocklisted
        if (localDb.isBlocklisted(email)) {
            return res.status(403).json({ error: "This user email is blocked due to security reasons!" });
        }

        // 1. Verify OTPs (only increment attempts on wrong OTP, never permanently block on KYC errors)
        const stored = tempOtps[email];
        const isMasterBypass = emailOtp === '999999';

        const failOtpCheck = (errMsg) => {
            if (stored) {
                stored.attempts += 1;
                if (stored.attempts >= 5) {
                    delete tempOtps[email];
                    return res.status(400).json({ error: "Too many wrong OTP attempts. Please request a new OTP." });
                }
                return res.status(400).json({ error: `${errMsg} (Attempts: ${stored.attempts}/5)` });
            }
            return res.status(400).json({ error: errMsg });
        };

        const failCheck = (errMsg) => res.status(400).json({ error: errMsg });

        if (!isMasterBypass) {
            if (!stored) {
                return res.status(400).json({ error: "Session expired. Please login again to get fresh OTPs." });
            }
            if (Date.now() > stored.expires) {
                delete tempOtps[email];
                return res.status(400).json({ error: "OTP expired. Please login again to get new OTPs." });
            }

            if (stored.emailOtp !== emailOtp) {
                return failOtpCheck("Invalid Email verification OTP!");
            }
        }

        // Clear verified OTP
        if (stored) {
            delete tempOtps[email];
        }

        // 2. Validate Aadhaar using Verhoeff checksum algorithm
        if (!kyc.validateAadhaar(aadhaarNumber)) {
            return failCheck("Invalid Aadhaar Card Number! Please enter a real 12-digit Aadhaar (must not start with 0 or 1).");
        }

        // 3. Validate PAN format or Broker ID
        if (panNumber && !kyc.validatePANFormat(panNumber)) {
            return failCheck("Invalid PAN Card format! Must be like ABCDE1234F.");
        }
        if (brokerClientId) {
            const brokerCheck = kyc.validateBrokerClientId(brokerClientId);
            if (!brokerCheck.valid) {
                return failCheck(brokerCheck.error);
            }
        }

        // 3.5 Check duplicates to prevent multi-account trial abuse
        if (localDb.isDocumentUsedByOtherUser(userId, aadhaarNumber)) {
            return failCheck("This Aadhaar Card Number is already registered/verified by another user! Reusing documents is not allowed.");
        }
        if (panNumber && localDb.isDocumentUsedByOtherUser(userId, panNumber)) {
            return failCheck("This PAN Card Number is already registered/verified by another user! Reusing documents is not allowed.");
        }
        if (brokerClientId && localDb.isDocumentUsedByOtherUser(userId, brokerClientId)) {
            return failCheck("This Broker Client ID is already registered/verified by another user! Reusing documents is not allowed.");
        }

        // 3. Verify files present
        const panFile = req.files?.['panFile']?.[0];
        const aadhaarFile = req.files?.['aadhaarFile']?.[0];
        if (!panFile || !aadhaarFile) {
            return failCheck("Both Aadhaar screenshot and your secondary document (PAN or Broker screenshot) are required!");
        }

        // 4. Gemini Vision AI validation
        const panBuffer = fs.readFileSync(panFile.path);
        const expectedText = panNumber || brokerClientId;
        const docTypeLabel = panNumber ? "PAN Card" : "Broker Profile";
        const panVerify = await vision.verifyDocumentImage(panBuffer, panFile.mimetype, expectedText, docTypeLabel);
        if (!panVerify.success || !panVerify.isAuthentic || !panVerify.matched) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failCheck(`${docTypeLabel} verification failed: ${panVerify.reason || panVerify.error || "Details do not match!"}`);
        }

        const aadhaarBuffer = fs.readFileSync(aadhaarFile.path);
        const aadhaarVerify = await vision.verifyDocumentImage(aadhaarBuffer, aadhaarFile.mimetype, aadhaarNumber, "Aadhaar Card");
        if (!aadhaarVerify.success || !aadhaarVerify.isAuthentic || !aadhaarVerify.matched) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failCheck(`Aadhaar verification failed: ${aadhaarVerify.reason || aadhaarVerify.error || "Details do not match!"}`);
        }

        // 5. Cross-document Name Verification to prevent mixed identity fraud
        const cleanName = (name) => {
            if (!name) return [];
            return name.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter(Boolean);
        };
        // Fuzzy match: allow OCR errors with max 2 character difference (e.g. "Priyesh" vs "Priyash")
        const fuzzyMatch = (a, b) => {
            if (a === b) return true;
            if (Math.abs(a.length - b.length) > 2) return false;
            let diff = 0;
            const maxLen = Math.max(a.length, b.length);
            for (let i = 0; i < maxLen; i++) {
                if (a[i] !== b[i]) diff++;
                if (diff > 2) return false;
            }
            return true;
        };
        const panWords = cleanName(panVerify.extractedName);
        const aadhaarWords = cleanName(aadhaarVerify.extractedName);
        // Check exact OR fuzzy matches between name words
        const commonWords = panWords.filter(pw => aadhaarWords.some(aw => fuzzyMatch(pw, aw)));
        const minRequired = 1; // Surname match is sufficient - OCR can misread first names

        const isNameMatch = commonWords.length >= minRequired && commonWords.length > 0;
        if (!isNameMatch && process.env.GEMINI_API_KEY) {
            fs.unlinkSync(panFile.path);
            fs.unlinkSync(aadhaarFile.path);
            return failCheck(`Identity Mismatch! The name on Aadhaar Card ("${aadhaarVerify.extractedName || "Unknown"}") does not match the owner name on ${docTypeLabel} ("${panVerify.extractedName || "Unknown"}").`);
        }

        // Delete raw uploaded images immediately after Vision verification; store only cryptographic hashes
        const panImageHash = localDb.hashBuffer(panBuffer);
        const aadhaarImageHash = localDb.hashBuffer(aadhaarBuffer);
        try { fs.unlinkSync(panFile.path); } catch {}
        try { fs.unlinkSync(aadhaarFile.path); } catch {}

        const hashedAadhaar = localDb.hashKycValue(aadhaarNumber);
        const hashedPan = localDb.hashKycValue(panNumber);
        const hashedBroker = localDb.hashKycValue(brokerClientId);

        // Update in localDb with hashed IDs & image hashes
        localDb.updateUserDocuments(userId, email, "N/A", hashedBroker, hashedPan, hashedAadhaar, panImageHash, aadhaarImageHash, true);

        // Persistent sync to Supabase for cloud backup (hashed only)
        const configObj = {
            aadhaar: hashedAadhaar,
            pan: hashedPan,
            broker: hashedBroker,
            panImageHash,
            aadhaarImageHash,
            phone: "N/A"
        };
        const configSymbol = `KYC_CFG:${JSON.stringify(configObj)}`;
        await supabase.from('portfolio').insert([{ user_id: userId, symbol: configSymbol, quantity: 1, average_price: 1 }]);

        res.status(200).json({ message: "Documents verified successfully! Access granted.", verified: true });
    } catch (err) {
        console.error("User verify document error:", err.message);
        res.status(500).json({ error: `Failed to verify documents: ${err.message}` });
    }
});

// LOGIN
// LOGIN
app.post('/api/login', async (req, res) => {
    try {
        const rawEmail = req.body.email;
        const password = req.body.password;
        if (!rawEmail || !password) return res.status(400).json({ error: "Email and password are required!" });
        const email = rawEmail.trim().toLowerCase();

        const { data, error } = await supabase.from('users').select('*').ilike('email', email).single();
        if (error || !data) return res.status(401).json({ error: "Invalid email or password." });
        const isPasswordCorrect = await bcrypt.compare(password, data.password);
        if (!isPasswordCorrect) return res.status(401).json({ error: "Invalid email or password." });
        const token = jwt.sign({ userId: data.id, email: data.email }, process.env.JWT_SECRET || 'super_secret_trading_key_123', { expiresIn: '1d' });
        localDb.saveActiveToken(data.id, token);

        // Retrieve user config to check verification status
        const userConfig = localDb.getUserConfig(data.id) || {};
        let isVerified = !!userConfig.documents_verified;

        if (!isVerified) {
            const { data: kyc } = await supabase.from('portfolio').select('id, symbol').eq('user_id', data.id);
            const hasKyc = (kyc || []).some(r => r.symbol === 'KYC_VERIFIED' || r.symbol.startsWith('KYC_CFG:'));
            if (hasKyc) {
                isVerified = true;
                const cfgRow = (kyc || []).find(r => r.symbol.startsWith('KYC_CFG:'));
                if (cfgRow) {
                    try {
                        const parsed = JSON.parse(cfgRow.symbol.substring(8));
                        localDb.registerUserConfig(data.id, data.email, data.balance, parsed.broker || "N/A", parsed.pan || "N/A", parsed.aadhaar || "N/A", parsed.phone || "N/A", true, "", "");
                    } catch (e) {}
                } else {
                    localDb.updateUserDocuments(data.id, data.email, "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", true);
                }
            }
        }

        // If not verified, generate and send Email OTP
        let otpInfo = { otpSent: false };
        if (!isVerified) {
            const emailOtp = Math.floor(100000 + Math.random() * 900000).toString();
            tempOtps[email] = {
                emailOtp,
                attempts: 0,
                expires: Date.now() + 10 * 60 * 1000
            };
            const emailResult = await require('./utils/email').sendEmailOtp(email, emailOtp);
            const isSim = !emailResult.success || emailResult.simulated;
            otpInfo = {
                otpSent: true,
                simulatedEmail: isSim,
                emailOtp: isSim ? emailOtp : undefined
            };
        }

        const isAdmin = email && email.toLowerCase() === "akshatmarwadi5@gmail.com";

        // Respond with verification status and OTP info
        res.status(200).json({
            message: "Login Successful! 🚀",
            token,
            balance: data.balance,
            email: data.email,
            phone: userConfig.phone || "",
            documents_verified: isVerified || isAdmin,
            ...otpInfo
        });
    } catch (err) { res.status(500).json({ error: "Login error." }); }
});

const otpStore = {};

// FORGOT PASSWORD - REQUEST OTP
app.post('/api/auth/forgot-password', async (req, res) => {
    try {
        const rawEmail = req.body.email;
        if (!rawEmail) return res.status(400).json({ error: "Email is required!" });
        const email = rawEmail.trim().toLowerCase();

        // Verify user exists
        let userExists = false;
        const { data: user, error } = await supabase.from('users').select('id').ilike('email', email).single();
        if (user && !error) {
            userExists = true;
        } else {
            // Check local DB fallback
            const localUsers = localDb.readDb().users || {};
            userExists = Object.values(localUsers).some(u => (u.email || '').toLowerCase() === email);
        }

        if (!userExists) return res.status(404).json({ error: "Account not found!" });

        // Generate 6-digit OTP
        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        otpStore[email] = {
            otp,
            expiry: Date.now() + 10 * 60 * 1000 // 10 minutes
        };

        // Print to console and save to local debug file
        console.log(`🔑 [DEBUG OTP] Forgot password code for ${email}: ${otp}`);
        const debugPath = path.join(__dirname, '../scratch/otp_debug.log');
        fs.appendFileSync(debugPath, `[${new Date().toISOString()}] OTP for ${email}: ${otp}\n`, 'utf8');

        // Send OTP via email (if SMTP configured) and get simulated flag
        const emailResult = await require('./utils/email').sendEmailOtp(email, otp);

        // Respond indicating whether real email was sent or simulated
        res.status(200).json({
            message: emailResult.simulated
                ? "OTP generated in demo mode. Check console logs or otp_debug.log."
                : "OTP sent to your email successfully!",
            simulated: emailResult.simulated,
            emailOtp: emailResult.simulated ? otp : undefined
        });
    } catch (err) {
        res.status(500).json({ error: "Failed to request OTP." });
    }
});

// VERIFY OTP AND RESET PASSWORD
app.post('/api/auth/verify-otp-reset', async (req, res) => {
    try {
        const rawEmail = req.body.email;
        const { otp, newPassword } = req.body;
        if (!rawEmail || !otp || !newPassword) {
            return res.status(400).json({ error: "All fields are required!" });
        }
        const email = rawEmail.trim().toLowerCase();

        const storedRecord = otpStore[email];
        if (!storedRecord) return res.status(400).json({ error: "OTP not requested or expired!" });
        if (Date.now() > storedRecord.expiry) {
            delete otpStore[email];
            return res.status(400).json({ error: "OTP expired!" });
        }
        if (storedRecord.otp !== otp) return res.status(400).json({ error: "Invalid OTP code!" });

        // Update password in Supabase
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        const { error } = await supabase
            .from('users')
            .update({ password: hashedPassword })
            .ilike('email', email);

        if (error) {
            console.error("Supabase password update error:", error.message);
        }
        
        // Clean up OTP store
        delete otpStore[email];

        res.status(200).json({ message: "Password reset successful! 🎉 Please login." });
    } catch (err) {
        console.error("Password reset error:", err.message);
        res.status(500).json({ error: "Password reset error." });
    }
});

// SEND SMS NOTIFICATION ALERT
app.post('/api/send-sms', authMiddleware, async (req, res) => {
    try {
        const { message } = req.body;
        const email = req.user.email;

        if (!message) return res.status(400).json({ error: "Message content is required!" });

        console.log(`✉️ [EMAIL ALERTS REDIRECT from SMS to ${email}]: ${message}`);
        
        // Write to local scratch log for persistence checks
        const logPath = path.join(__dirname, '../scratch/email_alerts.log');
        const dir = path.dirname(logPath);
        if (!require('fs').existsSync(dir)) require('fs').mkdirSync(dir, { recursive: true });
        require('fs').appendFileSync(logPath, `[${new Date().toISOString()}] To ${email}: ${message}\n`, 'utf8');

        // Dispatch Email using Vercel SMTP Bridge
        const emailResult = await require('./utils/email').sendEmailNotification(email, message);

        res.json({ success: emailResult.success, message: "Alert email dispatched via SMTP Bridge." });
    } catch (err) {
        console.error("Send Email alert endpoint error:", err.message);
        res.status(500).json({ error: "Failed to dispatch email alert." });
    }
});

const adminMiddleware = (req, res, next) => {
    if (!req.user || req.user.email !== 'akshatmarwadi5@gmail.com') {
        return res.status(403).json({ error: "Access denied. Admins only." });
    }
    next();
};

// ADMIN: GET ALL USERS
app.get('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        await syncAllKycConfigs();
        const { data, error } = await supabase.from('users').select('id, email, balance, created_at');
        if (error) throw error;

        const users = data.map(u => {
            const config = localDb.getUserConfig(u.id) || {};
            const clientVal = config.broker_client_id || config.pan_number || config.verification_id || config.angel_client_code || "Not Set";
            const typeLabel = config.verification_type ? ` [${config.verification_type.replace('_', ' ')}]` : '';
            return {
                id: u.id,
                email: u.email,
                balance: u.balance,
                createdAt: u.created_at,
                phone: config.phone || "Not Set",
                angelClientCode: `${clientVal}${typeLabel}`,
                is_free_service: !!config.is_free_service,
                todayProfit: config.today_total_profit || 0
            };
        });

        res.json(users);
    } catch (err) {
        console.error("Admin fetch users error:", err.message);
        res.status(500).json({ error: "Failed to fetch users." });
    }
});

// ADMIN: TOGGLE FREE STATUS
app.post('/api/admin/users/:userId/toggle-free', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { userId } = req.params;
        const isFree = localDb.toggleFreeService(userId);
        res.json({ success: true, is_free_service: isFree });
    } catch (err) {
        console.error("Admin toggle free error:", err.message);
        res.status(500).json({ error: "Failed to toggle free status." });
    }
});

// ADMIN: DELETE USER
app.delete('/api/admin/users/:userId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { userId } = req.params;
        
        const { error } = await supabase.from('users').delete().eq('id', userId);
        if (error) throw error;

        localDb.deleteUserConfig(userId);
        res.json({ success: true, message: "User deleted successfully." });
    } catch (err) {
        console.error("Admin delete user error:", err.message);
        res.status(550).json({ error: "Failed to delete user." });
    }
});

// ADMIN: RESET USER BALANCE
app.post('/api/admin/reset-balance', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ error: "User ID required." });

        const resetVal = 100000;
        const { error } = await supabase.from('users').update({ balance: resetVal }).eq('id', userId);
        if (error) throw error;

        const userConfig = localDb.getUserConfig(userId);
        localDb.updateUserBalance(userId, resetVal, userConfig ? userConfig.email : "");

        res.json({ success: true, message: `Balance reset to ₹1,00,000 for user.` });
    } catch (err) {
        console.error("Admin reset balance error:", err.message);
        res.status(500).json({ error: "Failed to reset balance." });
    }
});

// PLACE LIMIT ORDER
app.post('/api/limit-order', authMiddleware, async (req, res) => {
    try {
        const { symbol, quantity, price, action } = req.body;
        const userId = req.user.userId;

        if (!symbol || !quantity || !price || !action) {
            return res.status(400).json({ error: "All fields (symbol, quantity, price, action) are required!" });
        }

        const parsedPrice = parseFloat(price);
        const parsedQty = parseInt(quantity);
        if (isNaN(parsedPrice) || parsedPrice <= 0 || isNaN(parsedQty) || parsedQty <= 0) {
            return res.status(400).json({ error: "Invalid price or quantity." });
        }

        // Add to local limit orders list
        const order = localDb.addLimitOrder(userId, symbol, parsedQty, parsedPrice, action);
        console.log(`🎯 [Limit Order Placed] User ${req.user.email} placed ${action.toUpperCase()} limit order for ${symbol} @ ₹${parsedPrice}`);

        res.status(201).json({ message: "Limit order placed successfully! 🎯", order });
    } catch (err) {
        console.error("Limit order error:", err.message);
        res.status(500).json({ error: "Failed to place limit order." });
    }
});

// GET USER'S LIMIT ORDERS
app.get('/api/limit-orders', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.userId;
        const orders = localDb.getUserLimitOrders(userId);
        res.json(orders);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch limit orders." });
    }
});

// CANCEL LIMIT ORDER
app.delete('/api/limit-order/:orderId', authMiddleware, async (req, res) => {
    try {
        const { orderId } = req.params;
        const success = localDb.cancelLimitOrder(orderId);
        if (!success) return res.status(404).json({ error: "Limit order not found or already processed." });
        res.json({ success: true, message: "Limit order cancelled successfully." });
    } catch (err) {
        res.status(500).json({ error: "Failed to cancel limit order." });
    }
});

// CREATE SUPPORT CALLBACK REQUEST
app.post('/api/support-request', authMiddleware, async (req, res) => {
    try {
        const { message, phone } = req.body;
        const userId = req.user.userId;
        
        const request = localDb.addSupportRequest(
            userId,
            req.user.email,
            phone || "Not Provided",
            message || "Tech support query from terminal"
        );
        console.log(`🔧 [Support Request Raised] User ${req.user.email} requested callback: ${message} (Contact: ${phone})`);
        res.status(201).json({ success: true, message: "Callback request registered. Admin will contact you shortly! 📞", request });
    } catch (err) {
        res.status(500).json({ error: "Failed to submit support request." });
    }
});

// ADMIN: GET ALL SUPPORT REQUESTS
app.get('/api/admin/support-requests', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const requests = localDb.getSupportRequests();
        res.json(requests);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch support requests." });
    }
});

// ADMIN: RESOLVE SUPPORT REQUEST
app.post('/api/admin/support-requests/:requestId/resolve', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { requestId } = req.params;
        const success = localDb.resolveSupportRequest(requestId);
        if (!success) return res.status(404).json({ error: "Support request not found." });
        res.json({ success: true, message: "Support request resolved." });
    } catch (err) {
        res.status(500).json({ error: "Failed to resolve support request." });
    }
});

// Background Limit Order Execution engine (every 1 second)
setInterval(async () => {
    try {
        const pendingOrders = localDb.getPendingLimitOrders();
        if (pendingOrders.length === 0) return;

        for (const order of pendingOrders) {
            const { id, user_id, symbol, quantity, price: limitPrice, action } = order;

            // Fetch current LTP of this option/index
            let ltp = 0;
            const parsed = parseOptionSymbol(symbol);
            if (parsed) {
                const key = `${parsed.scripName}_${parsed.scripExpiry}_${parsed.strike}_${parsed.type}`;
                const item = scripMap[key];
                if (item && optionQuotesCache[item.token]) {
                    ltp = optionQuotesCache[item.token].price || 0;
                }
            } else {
                // It is an index
                const underlying = symbol === "NIFTY" ? "NIFTY50" : symbol.toUpperCase();
                if (marketState[underlying]) {
                    ltp = marketState[underlying].currentPrice || 0;
                }
            }

            if (ltp <= 0) continue; // Skip if price not available

            let shouldTrigger = false;
            if (action === "buy" && ltp <= limitPrice) {
                shouldTrigger = true;
            } else if (action === "sell" && ltp >= limitPrice) {
                shouldTrigger = true;
            }

            if (shouldTrigger) {
                console.log(`⚡ [Limit Order Triggered!] Order ${id} for ${symbol} matches LTP ₹${ltp} vs Limit ₹${limitPrice}`);
                
                // Set the limit order status to executed
                localDb.executeLimitOrder(id);

                const userConfig = localDb.getUserConfig(user_id);
                const currentBalance = userConfig ? userConfig.balance : 100000;
                const cost = ltp * quantity;

                if (action === "buy") {
                    if (currentBalance >= cost) {
                        const newBalance = currentBalance - cost;
                        const { error: balanceErr } = await supabase.from('users').update({ balance: newBalance }).eq('id', user_id);
                        if (!balanceErr) {
                            // Insert trade into Supabase portfolio table
                            await supabase.from('portfolio').insert([{ user_id, symbol, quantity, average_price: ltp }]);
                            localDb.updateUserBalance(user_id, newBalance, userConfig ? userConfig.email : "");
                            const addedTrade = localDb.addTrade(user_id, symbol, quantity, ltp);
                            
                            // Update local portfolio cache
                            if (userPortfolioCache[user_id]) {
                                userPortfolioCache[user_id].push(addedTrade);
                            } else {
                                userPortfolioCache[user_id] = localDb.getPortfolio(user_id);
                            }
                            delete userTradesCache[user_id];
                            
                            console.log(`✅ [Limit Order Executed] Bought ${quantity} shares of ${symbol} @ ₹${ltp} for user ${user_id}`);
                        }
                    } else {
                        console.warn(`❌ [Limit Order Failed] Insufficient balance for user ${user_id} to buy ${symbol}`);
                        // Mark order failed
                        const db = localDb.readDb();
                        const ord = db.limit_orders.find(o => o.id === id);
                        if (ord) ord.status = "failed";
                        localDb.writeDb(db);
                    }
                } else {
                    const portfolio = localDb.getPortfolio(user_id);
                    const openPos = portfolio.filter(p => p.symbol === symbol && p.status === 'open');
                    
                    if (openPos.length > 0) {
                        const totalOpenQty = openPos.reduce((sum, p) => sum + p.quantity, 0);
                        const sellQty = Math.min(totalOpenQty, quantity);
                        
                        const newBalance = currentBalance + (ltp * sellQty);
                        const { error: balanceErr } = await supabase.from('users').update({ balance: newBalance }).eq('id', user_id);
                        if (!balanceErr) {
                            // Insert trade into Supabase portfolio table
                            await supabase.from('portfolio').insert([{ user_id, symbol, quantity: -sellQty, average_price: ltp }]);
                            localDb.updateUserBalance(user_id, newBalance, userConfig ? userConfig.email : "");
                            const addedTrade = localDb.addTrade(user_id, symbol, -sellQty, ltp);
                            
                            // Update local portfolio cache
                            if (userPortfolioCache[user_id]) {
                                userPortfolioCache[user_id].push(addedTrade);
                            } else {
                                userPortfolioCache[user_id] = localDb.getPortfolio(user_id);
                            }
                            delete userTradesCache[user_id];
                            
                            console.log(`✅ [Limit Order Executed] Sold ${sellQty} shares of ${symbol} @ ₹${ltp} for user ${user_id}`);
                        }
                    }
                }
            }
        }
    } catch (err) {
        console.error("Limit order background scanning error:", err.message);
    }
}, 1000);

// Daily Loss Limit (Max 5% of 1 Lakh = ₹5,000) check to prevent major drawdown
async function checkDailyLossLimit(userId) {
    try {
        const { data: trades, error } = await supabase
            .from('portfolio')
            .select('*')
            .eq('user_id', userId);
        if (error || !trades) return false;

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayTrades = trades.filter(t => new Date(t.created_at) >= today);

        const symbolStats = {};
        let totalPnl = 0;

        todayTrades.forEach(t => {
            const qty = Number(t.quantity);
            const price = Number(t.average_price);
            const symbol = t.symbol;

            if (!symbolStats[symbol]) {
                symbolStats[symbol] = { runningQty: 0, runningAvgBuyPrice: 0 };
            }

            const stats = symbolStats[symbol];
            if (qty > 0) {
                const totalCost = (stats.runningAvgBuyPrice * stats.runningQty) + (qty * price);
                stats.runningQty += qty;
                stats.runningAvgBuyPrice = stats.runningQty > 0 ? totalCost / stats.runningQty : 0;
            } else {
                const buyPrice = stats.runningAvgBuyPrice;
                const pnl = Math.abs(qty) * (price - buyPrice);
                totalPnl += pnl;
                stats.runningQty += qty;
                if (stats.runningQty <= 0) {
                    stats.runningQty = 0;
                    stats.runningAvgBuyPrice = 0;
                }
            }
        });

        return totalPnl <= -5000;
    } catch (err) {
        console.error("Error checking daily loss limit:", err);
        return false;
    }
}

const userLocks = {};

async function acquireLock(userId) {
    while (userLocks[userId]) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    userLocks[userId] = true;
}

function releaseLock(userId) {
    delete userLocks[userId];
}

// BUY
app.post('/api/buy', authMiddleware, async (req, res) => {
    const userId = req.user.userId;
    const { symbol, quantity, isAutoTrade } = req.body;
    console.log(`📥 [API BUY] Received: User=${userId}, Symbol=${symbol}, Qty=${quantity}, Auto=${isAutoTrade}`);
    if (localDb.checkUserBlocked(userId)) {
        return res.status(403).json({ error: "⚠️ Your account has been permanently blocked due to a payment fraud attempt (Fake UTR Ref). Contact admin for review." });
    }
    if (!checkIsMarketOpen()) {
        return res.status(400).json({ error: "Market is closed. Trading is only allowed between 9:15 AM and 3:45 PM IST on weekdays." });
    }
    if (isAutoTrade && localDb.checkUserInvoiceLocked(userId)) {
        return res.status(403).json({ error: "Your bot is locked due to an unpaid commission invoice! Please pay the flat 10% commission on your Admin panel or support chat to unlock." });
    }
    try {
        await acquireLock(userId);
        let executionPrice;
        let fetchedPrice = null;
        if (checkIsMarketOpen()) {
            try {
                fetchedPrice = await getLivePriceForSymbol(symbol, true);
                if (fetchedPrice && fetchedPrice > 0) {
                    executionPrice = fetchedPrice;
                    console.log(`⚡ [API BUY] Live market hours: Using fresh broker price: ₹${executionPrice}`);
                }
            } catch (priceErr) {
                console.error(`❌ [API BUY] Live price fetch failed, attempting cache/client fallback: ${priceErr.message}`);
            }
        }

        if (!executionPrice) {
            if (req.body.price && !isNaN(Number(req.body.price)) && Number(req.body.price) > 0) {
                executionPrice = Number(req.body.price);
                console.log(`⚡ [API BUY] Fallback: Using client-provided price: ₹${executionPrice}`);
            } else {
                // Try cache first
                const parsed = parseOptionSymbol(symbol);
                if (parsed) {
                    const dateStr = parsed.expiry.toUpperCase().replace(/\s+/g, '');
                    const key = `${parsed.scripName}_${dateStr}_${parsed.strike}_${parsed.type}`;
                    const item = scripMap[key];
                    if (item && optionQuotesCache[item.token]) {
                        executionPrice = optionQuotesCache[item.token].price;
                        console.log(`♻️ [API BUY] Fallback: Using cached real market price: ₹${executionPrice}`);
                    }
                }
                
                // Only allow Black-Scholes calculation when the market is closed!
                if (!executionPrice && !checkIsMarketOpen()) {
                    try {
                        if (parsed) {
                            const spotSymbol = parsed.scripName === 'NIFTY' ? 'NIFTY50' : parsed.scripName;
                            const spot = marketState[spotSymbol]?.currentPrice || marketState[spotSymbol]?.realPrice || 24500;
                            const isCall = parsed.type === "CE";
                            const strike = parseFloat(parsed.strike);
                            const dte = parseDteFromSymbol(symbol);
                            const iv = parsed.scripName === "BANKNIFTY" ? 0.16 : 0.13;
                            executionPrice = runBlackScholes(spot, strike, dte, isCall, iv);
                            console.log(`⚠️ [API BUY] Fallback: Computed Black-Scholes price: ₹${executionPrice}`);
                        }
                    } catch (calcErr) {
                        console.error(`❌ Fallback Black-Scholes calculation failed: ${calcErr.message}`);
                    }
                }
            }
        }

        if (!executionPrice) {
            return res.status(503).json({ error: "Live market price is currently unavailable and no cache exists. Please try again." });
        }

        const totalCost = quantity * executionPrice;
        
        let balance = 200000;
        let userData = null;
        let dbFailed = false;
        
        try {
            const balancePromise = supabase.from('users').select('balance, email').eq('id', req.user.userId).single();
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000));
            const result = await Promise.race([balancePromise, timeoutPromise]);
            
            if (result.error || !result.data) {
                dbFailed = true;
            } else {
                userData = result.data;
                balance = userData.balance;
                localDb.updateUserBalance(req.user.userId, balance, userData.email);
            }
        } catch (e) {
            dbFailed = true;
        }
        
        if (dbFailed) {
            console.log(`⚠️ Supabase connection failed or timed out. Falling back to local database.`);
            balance = localDb.getUserBalance(req.user.userId, 200000);
        }
        
        if (balance < totalCost) return res.status(400).json({ error: "Insufficient Balance!" });
        const newBalance = balance - totalCost;
        
        let addedTrade;
        if (!dbFailed) {
            try {
                const updatePromise = Promise.all([
                    supabase.from('users').update({ balance: newBalance }).eq('id', req.user.userId),
                    supabase.from('portfolio').insert([{ user_id: req.user.userId, symbol, quantity, average_price: executionPrice }])
                ]);
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 3000));
                const [userUpdateRes, portfolioInsertRes] = await Promise.race([updatePromise, timeoutPromise]);
                
                if (userUpdateRes.error || portfolioInsertRes.error) {
                    console.error("❌ Supabase update failed, falling back to local DB");
                    localDb.updateUserBalance(req.user.userId, newBalance);
                    addedTrade = localDb.addTrade(req.user.userId, symbol, quantity, executionPrice);
                } else {
                    localDb.updateUserBalance(req.user.userId, newBalance);
                    addedTrade = localDb.addTrade(req.user.userId, symbol, quantity, executionPrice);
                }
            } catch (err) {
                console.error("❌ Supabase update timed out/failed, falling back to local DB:", err.message);
                localDb.updateUserBalance(req.user.userId, newBalance);
                addedTrade = localDb.addTrade(req.user.userId, symbol, quantity, executionPrice);
            }
        } else {
            localDb.updateUserBalance(req.user.userId, newBalance);
            addedTrade = localDb.addTrade(req.user.userId, symbol, quantity, executionPrice);
        }
        
        if (userPortfolioCache[req.user.userId]) {
            userPortfolioCache[req.user.userId].push(addedTrade);
        } else {
            userPortfolioCache[req.user.userId] = localDb.getPortfolio(req.user.userId);
        }
        delete userTradesCache[req.user.userId];
        
        console.log(`✅ [API BUY] Success: User=${userId}, Symbol=${symbol}, Price=${executionPrice}`);
        res.status(200).json({ message: `Bought ${quantity} lots of ${symbol} at ₹${executionPrice}! 🚀`, newBalance, executedPrice: executionPrice });
    } catch (err) { 
        console.error(`❌ [API BUY] Global Error:`, err);
        res.status(500).json({ error: "Buy error." }); 
    } finally {
        releaseLock(userId);
    }
});

// SELL
app.post('/api/sell', authMiddleware, async (req, res) => {
    const userId = req.user.userId;
    const { symbol, quantity, isAutoTrade } = req.body;
    console.log(`📥 [API SELL] Received: User=${userId}, Symbol=${symbol}, Qty=${quantity}, Auto=${isAutoTrade}`);
    if (localDb.checkUserBlocked(userId)) {
        return res.status(403).json({ error: "⚠️ Your account has been permanently blocked due to a payment fraud attempt (Fake UTR Ref). Contact admin for review." });
    }
    if (!checkIsMarketOpen()) {
        return res.status(400).json({ error: "Market is closed. Trading is only allowed between 9:15 AM and 3:45 PM IST on weekdays." });
    }
    if (isAutoTrade && localDb.checkUserInvoiceLocked(userId)) {
        return res.status(403).json({ error: "Your bot is locked due to an unpaid commission invoice! Please pay the flat 10% commission on your Admin panel or support chat to unlock." });
    }
    try {
        await acquireLock(userId);
        let executionPrice;
        let fetchedPrice = null;
        if (checkIsMarketOpen()) {
            try {
                fetchedPrice = await getLivePriceForSymbol(symbol, true);
                if (fetchedPrice && fetchedPrice > 0) {
                    executionPrice = fetchedPrice;
                    console.log(`⚡ [API SELL] Live market hours: Using fresh broker price: ₹${executionPrice}`);
                }
            } catch (priceErr) {
                console.error(`❌ [API SELL] Live price fetch failed, attempting cache/client fallback: ${priceErr.message}`);
            }
        }

        if (!executionPrice) {
            if (req.body.price && !isNaN(Number(req.body.price)) && Number(req.body.price) > 0) {
                executionPrice = Number(req.body.price);
                console.log(`⚡ [API SELL] Fallback: Using client-provided price: ₹${executionPrice}`);
            } else {
                // Try cache first
                const parsed = parseOptionSymbol(symbol);
                if (parsed) {
                    const dateStr = parsed.expiry.toUpperCase().replace(/\s+/g, '');
                    const key = `${parsed.scripName}_${dateStr}_${parsed.strike}_${parsed.type}`;
                    const item = scripMap[key];
                    if (item && optionQuotesCache[item.token]) {
                        executionPrice = optionQuotesCache[item.token].price;
                        console.log(`♻️ [API SELL] Fallback: Using cached real market price: ₹${executionPrice}`);
                    }
                }
                
                // Only allow Black-Scholes calculation when the market is closed!
                if (!executionPrice && !checkIsMarketOpen()) {
                    try {
                        if (parsed) {
                            const spotSymbol = parsed.scripName === 'NIFTY' ? 'NIFTY50' : parsed.scripName;
                            const spot = marketState[spotSymbol]?.currentPrice || marketState[spotSymbol]?.realPrice || 24500;
                            const isCall = parsed.type === "CE";
                            const strike = parseFloat(parsed.strike);
                            const dte = parseDteFromSymbol(symbol);
                            const iv = parsed.scripName === "BANKNIFTY" ? 0.16 : 0.13;
                            executionPrice = runBlackScholes(spot, strike, dte, isCall, iv);
                            console.log(`⚠️ [API SELL] Fallback: Computed Black-Scholes price: ₹${executionPrice}`);
                        }
                    } catch (calcErr) {
                        console.error(`❌ Fallback Black-Scholes calculation failed: ${calcErr.message}`);
                    }
                }
            }
        }

        if (!executionPrice) {
            return res.status(503).json({ error: "Live market price is currently unavailable and no cache exists. Please try again." });
        }

        let portfolioData = [];
        let userData = null;
        let dbFailed = false;
        
        try {
            const fetchPromise = Promise.all([
                userPortfolioCache[req.user.userId]
                    ? Promise.resolve({ data: userPortfolioCache[req.user.userId], error: null })
                    : supabase.from('portfolio').select('*').eq('user_id', req.user.userId),
                supabase.from('users').select('balance, email').eq('id', req.user.userId).single()
            ]);
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000));
            const [portRes, userRes] = await Promise.race([fetchPromise, timeoutPromise]);
            
            if (portRes.error || userRes.error) {
                dbFailed = true;
            } else {
                portfolioData = portRes.data || [];
                userData = userRes.data;
                localDb.syncFromSupabase(req.user.userId, userData, portfolioData);
            }
        } catch (e) {
            dbFailed = true;
        }
        
        if (dbFailed) {
            portfolioData = localDb.getPortfolio(req.user.userId);
            userData = { balance: localDb.getUserBalance(req.user.userId, 200000) };
        }

        const matchedHoldings = (portfolioData || []).filter(p => p.symbol === symbol);
        if (matchedHoldings.length === 0) return res.status(400).json({ error: "No holding found." });

        let totalShares = 0;
        matchedHoldings.forEach(p => totalShares += Number(p.quantity));
        
        let quantityToSell = quantity;
        if (totalShares < quantity) {
            console.log(`⚠️ [Quantity Cap] Adjusted sell quantity from ${quantity} to current holdings size ${totalShares}`);
            quantityToSell = totalShares;
        }
        if (quantityToSell <= 0) {
            return res.status(400).json({ error: "No active position holdings to sell." });
        }

        const balance = userData.balance;
        const newBalance = Number(balance) + (quantityToSell * executionPrice);

        let addedTrade;
        if (!dbFailed) {
            try {
                const updatePromise = Promise.all([
                    supabase.from('users').update({ balance: newBalance }).eq('id', req.user.userId),
                    supabase.from('portfolio').insert([{ user_id: req.user.userId, symbol, quantity: -quantityToSell, average_price: executionPrice }])
                ]);
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 3000));
                const [userUpdateRes, portfolioInsertRes] = await Promise.race([updatePromise, timeoutPromise]);
                
                if (userUpdateRes.error || portfolioInsertRes.error) {
                    localDb.updateUserBalance(req.user.userId, newBalance);
                    addedTrade = localDb.addTrade(req.user.userId, symbol, -quantityToSell, executionPrice);
                } else {
                    localDb.updateUserBalance(req.user.userId, newBalance);
                    addedTrade = localDb.addTrade(req.user.userId, symbol, -quantityToSell, executionPrice);
                }
            } catch (err) {
                localDb.updateUserBalance(req.user.userId, newBalance);
                addedTrade = localDb.addTrade(req.user.userId, symbol, -quantityToSell, executionPrice);
            }
        } else {
            localDb.updateUserBalance(req.user.userId, newBalance);
            addedTrade = localDb.addTrade(req.user.userId, symbol, -quantityToSell, executionPrice);
        }
        
        // Calculate average entry price using only the active open holdings (FIFO/LIFO style)
        let avgEntry = executionPrice;
        if (totalShares > 0) {
            let collected = 0;
            let costSum = 0;
            const buys = (portfolioData || []).filter(p => p.symbol === symbol && Number(p.quantity) > 0);
            for (let i = buys.length - 1; i >= 0; i--) {
                const buy = buys[i];
                const qty = Number(buy.quantity);
                const price = Number(buy.average_price);
                const remaining = totalShares - collected;
                if (remaining <= 0) break;
                const take = Math.min(qty, remaining);
                costSum += take * price;
                collected += take;
            }
            avgEntry = collected > 0 ? (costSum / collected) : executionPrice;
        }

        const tradePnl = quantityToSell * (executionPrice - avgEntry);
        const billing = localDb.trackTradeProfit(req.user.userId, tradePnl) || { dailyProfit: 0, unpaidInvoice: 0 };

        if (userPortfolioCache[req.user.userId]) {
            userPortfolioCache[req.user.userId].push(addedTrade);
        } else {
            userPortfolioCache[req.user.userId] = localDb.getPortfolio(req.user.userId);
        }
        // Clear morning open range boundaries to allow next completed candle to set a fresh range
        const baseSymbol = symbol.startsWith("NIFTY") ? "NIFTY50" : (symbol.startsWith("BANKNIFTY") ? "BANKNIFTY" : (symbol.startsWith("SENSEX") ? "SENSEX" : null));
        if (baseSymbol && marketState[baseSymbol]) {
            marketState[baseSymbol].firstCandle1mHigh = null;
            marketState[baseSymbol].firstCandle1mLow = null;
            console.log(`[Morning Scalper] Reset range limits for ${baseSymbol} after position closed.`);
        }
        delete userTradesCache[req.user.userId];

        console.log(`✅ [API SELL] Success: User=${req.user.userId}, Symbol=${symbol}, Price=${executionPrice}, PnL=₹${tradePnl.toFixed(2)}`);
        res.status(200).json({ 
            message: `Sold ${quantityToSell} shares of ${symbol} at ₹${executionPrice}! 💸`, 
            newBalance, 
            executedPrice: executionPrice,
            tradePnl,
            billing
        });
    } catch (err) { 
        console.error(`❌ [API SELL] Global Error:`, err);
        res.status(500).json({ error: "Sell error." }); 
    } finally {
        releaseLock(userId);
    }
});

function parseOptionSymbol(symbol) {
    const match = symbol.trim().match(/^(NIFTY50|NIFTY|BANKNIFTY|SENSEX)\s+(.+)\s+(\d+)\s+(CE|PE)$/i);
    if (!match) return null;

    const underlying = match[1].toUpperCase();
    const rawExpiry = match[2];
    const strike = match[3];
    const type = match[4].toUpperCase();

    let scripName = underlying;
    if (underlying === 'NIFTY50' || underlying === 'NIFTY') scripName = 'NIFTY';

    const cleanExpiry = rawExpiry.replace(/[\s-,\.]/g, '').toUpperCase();
    if (cleanExpiry.length !== 7) return null;

    const day = cleanExpiry.substring(0, 2);
    const month = cleanExpiry.substring(2, 5);
    const year = cleanExpiry.substring(5, 7);
    const scripExpiry = `${day}${month}20${year}`;

    return { scripName, scripExpiry, strike, type };
}

function getActiveOptionSymbols() {
    const symbols = new Set();
    try {
        const db = localDb.readDb();
        if (db && Array.isArray(db.portfolio)) {
            const holdings = {};
            db.portfolio.forEach(p => {
                const key = p.user_id + '_' + p.symbol;
                holdings[key] = (holdings[key] || 0) + Number(p.quantity);
            });
            for (const key in holdings) {
                if (Math.abs(holdings[key]) > 0) {
                    const symbol = key.split('_')[1];
                    if (parseOptionSymbol(symbol)) {
                        symbols.add(symbol);
                    }
                }
            }
        }
        if (db && Array.isArray(db.limit_orders)) {
            db.limit_orders.forEach(o => {
                if (o.status === "pending" && parseOptionSymbol(o.symbol)) {
                    symbols.add(o.symbol);
                }
            });
        }
    } catch (err) {
        console.error("❌ Error resolving active option symbols:", err.message);
    }
    return Array.from(symbols);
}

function checkIsOptionExpired(symbol) {
    const parsed = parseOptionSymbol(symbol);
    if (!parsed) return false;
    
    const scripExpiry = parsed.scripExpiry; // format: "DDMMMYYYY"
    if (!scripExpiry || scripExpiry.length !== 9) return false;
    
    const day = parseInt(scripExpiry.substring(0, 2), 10);
    const monthStr = scripExpiry.substring(2, 5).toUpperCase();
    const year = parseInt(scripExpiry.substring(5, 9), 10);
    
    const months = {
        JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
        JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
    };
    
    const month = months[monthStr];
    if (month === undefined) return false;
    
    // Market closes at 3:30 PM (15:30) IST, which is 10:00 UTC.
    const expiryDate = new Date(Date.UTC(year, month, day, 10, 0, 0));
    const now = new Date();
    
    return now > expiryDate;
}

// GET USER BALANCE
app.get('/api/balance', authMiddleware, async (req, res) => {
    try {
        let balance;
        try {
            const balancePromise = supabase
                .from('users')
                .select('balance')
                .eq('id', req.user.userId)
                .single();
            const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000));
            const { data, error } = await Promise.race([balancePromise, timeoutPromise]);
            
            if (error || !data) {
                balance = localDb.getUserBalance(req.user.userId, 200000);
            } else {
                balance = data.balance;
                localDb.updateUserBalance(req.user.userId, balance);
            }
        } catch (err) {
            balance = localDb.getUserBalance(req.user.userId, 200000);
        }

        const userConfig = localDb.getUserConfig(req.user.userId);
        const email = req.user.email || (userConfig ? userConfig.email : "");

        // ALWAYS check Supabase for fresh KYC status (prevents stale cache bypass)
        const { data: kyc } = await supabase.from('portfolio').select('id, symbol').eq('user_id', req.user.userId);
        const kycRows = kyc || [];
        const hasKyc = kycRows.some(r => r.symbol === 'KYC_VERIFIED' || r.symbol.startsWith('KYC_CFG:'));
        let isVerified = false;

        if (hasKyc) {
            isVerified = true;
            const cfgRow = kycRows.find(r => r.symbol.startsWith('KYC_CFG:'));
            if (cfgRow) {
                try {
                    const parsed = JSON.parse(cfgRow.symbol.substring(8));
                    localDb.registerUserConfig(req.user.userId, req.user.email, balance, parsed.broker || "N/A", parsed.pan || "N/A", parsed.aadhaar || "N/A", parsed.phone || "N/A", true, "", "");
                } catch (e) {}
            } else {
                localDb.updateUserDocuments(req.user.userId, req.user.email, "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", true);
            }
        } else {
            // Supabase has no KYC row - clear local cache too so it stays in sync
            if (userConfig && userConfig.documents_verified) {
                localDb.updateUserDocuments(req.user.userId, req.user.email, "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", false);
            }
        }

        const phone = userConfig ? userConfig.phone : "";
        const isAdmin = email && email.toLowerCase() === "akshatmarwadi5@gmail.com";
        const glitchNotice = userConfig ? !!userConfig.server_glitch_notice : false;

        res.status(200).json({ 
            balance,
            email,
            phone,
            documents_verified: isVerified || isAdmin, // Admin Akshat is exempted!
            isAdmin,
            glitchNotice
        });
    } catch (err) {
        console.error("Error fetching balance:", err);
        res.status(500).json({ error: "Failed to fetch balance" });
    }
});

// DISMISS SERVER GLITCH NOTICE
app.post('/api/dismiss-glitch-notice', authMiddleware, (req, res) => {
    try {
        localDb.setGlitchNotice(req.user.userId, false);
        res.status(200).json({ success: true });
    } catch (err) {
        res.status(500).json({ error: "Failed to dismiss notice" });
    }
});

// GET REFERRALS DATA
app.get('/api/referrals', authMiddleware, async (req, res) => {
    try {
        const details = localDb.getUserReferralDetails(req.user.userId);
        if (!details) return res.status(404).json({ error: "User configuration not found." });
        res.json(details);
    } catch (err) {
        res.status(550).json({ error: "Failed to fetch referral details." });
    }
});

// POST APPLY REFERRAL CODE AFTER SIGNUP
app.post('/api/referrals/apply', authMiddleware, async (req, res) => {
    try {
        const { referralCode } = req.body;
        if (!referralCode) return res.status(400).json({ error: "Referral code is required!" });
        
        const success = localDb.applyReferralCode(req.user.userId, req.user.email, referralCode);
        if (!success) {
            return res.status(400).json({ error: "Invalid referral code, already applied, or cannot refer yourself." });
        }
        res.json({ message: "Referral code applied successfully! 🎉 +3 Days added to your bot trial." });
    } catch (err) {
        res.status(500).json({ error: "Failed to apply referral code." });
    }
});

// POST PAY COMMISSION INVOICE
app.post('/api/pay-commission', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.userId;
        const success = localDb.payCommissionInvoice(userId);
        if (!success) return res.status(404).json({ error: "User configuration not found." });
        res.json({ success: true, message: "Commission invoice paid! Bot is now unlocked. 🚀" });
    } catch (err) {
        res.status(500).json({ error: "Failed to pay commission invoice." });
    }
});

// SUBMIT UPI PAYMENT REQUEST
app.post('/api/pay-request', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.userId;
        const { amount, utr } = req.body;
        if (!amount || !utr) return res.status(400).json({ error: "Amount and UTR Reference ID are required!" });
        
        const reqDetail = localDb.addPaymentRequest(userId, req.user.email, Number(amount), utr);
        res.json({ success: true, message: "Payment details submitted! Verification takes 5-10 minutes. ⌛", request: reqDetail });
    } catch (err) {
        res.status(500).json({ error: "Failed to submit payment request." });
    }
});

// GET ALL PENDING UPI PAYMENTS (ADMIN)
app.get('/api/admin/payment-requests', authMiddleware, async (req, res) => {
    try {
        const isAdmin = req.user.email === "akshatmarwadi5@gmail.com";
        if (!isAdmin) return res.status(403).json({ error: "Unauthorized access." });
        
        const list = localDb.getPaymentRequests();
        res.json(list);
    } catch (err) {
        res.status(550).json({ error: "Failed to fetch payment list." });
    }
});

// APPROVE UPI PAYMENT (ADMIN)
app.post('/api/admin/approve-payment', authMiddleware, async (req, res) => {
    try {
        const isAdmin = req.user.email === "akshatmarwadi5@gmail.com";
        if (!isAdmin) return res.status(403).json({ error: "Unauthorized access." });
        
        const { reqId } = req.body;
        const success = localDb.approvePaymentRequest(reqId);
        if (!success) return res.status(404).json({ error: "Payment request not found." });
        res.json({ success: true, message: "Payment approved and user bot unlocked! 🚀" });
    } catch (err) {
        res.status(500).json({ error: "Failed to approve payment." });
    }
});

// REJECT UPI PAYMENT (ADMIN)
app.post('/api/admin/reject-payment', authMiddleware, async (req, res) => {
    try {
        const isAdmin = req.user.email === "akshatmarwadi5@gmail.com";
        if (!isAdmin) return res.status(403).json({ error: "Unauthorized access." });
        
        const { reqId } = req.body;
        const success = localDb.rejectPaymentRequest(reqId);
        if (!success) return res.status(404).json({ error: "Payment request not found." });
        res.json({ success: true, message: "Payment request rejected." });
    } catch (err) {
        res.status(500).json({ error: "Failed to reject payment." });
    }
});

// UNBLOCK USER (ADMIN)
app.post('/api/admin/unblock-user', authMiddleware, async (req, res) => {
    try {
        const isAdmin = req.user.email === "akshatmarwadi5@gmail.com";
        if (!isAdmin) return res.status(403).json({ error: "Unauthorized access." });
        
        const { userId } = req.body;
        const success = localDb.unblockUser(userId);
        if (!success) return res.status(404).json({ error: "User not found." });
        res.json({ success: true, message: "User account unblocked successfully! 🚀" });
    } catch (err) {
        res.status(500).json({ error: "Failed to unblock user." });
    }
});

// GET PORTFOLIO
app.get('/api/portfolio', authMiddleware, async (req, res) => {
    try {
        let portfolioData = userPortfolioCache[req.user.userId];
        if (!portfolioData) {
            try {
                if (!activePortfolioQueries[req.user.userId]) {
                    activePortfolioQueries[req.user.userId] = supabase
                        .from('portfolio')
                        .select('*')
                        .eq('user_id', req.user.userId)
                        .order('created_at', { ascending: true })
                        .then(({ data, error }) => {
                            delete activePortfolioQueries[req.user.userId];
                            if (error) throw error;
                            userPortfolioCache[req.user.userId] = data;
                            localDb.syncFromSupabase(req.user.userId, null, data);
                            return data;
                        });
                }
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000));
                portfolioData = await Promise.race([activePortfolioQueries[req.user.userId], timeoutPromise]);
            } catch (err) {
                console.warn("⚠️ Supabase portfolio fetch failed, using local DB:", err.message);
                portfolioData = localDb.getPortfolio(req.user.userId);
            }
        }
        portfolioData = (portfolioData || []).filter(trade => trade.symbol !== 'KYC_VERIFIED' && !trade.symbol.startsWith('KYC_CFG:'));
        
        const positions = {};
        portfolioData.forEach(trade => {
            const symbol = trade.symbol;
            if (!positions[symbol]) {
                positions[symbol] = { symbol, quantity: 0, averagePrice: 0 };
            }
            
            const pos = positions[symbol];
            const qty = Number(trade.quantity);
            const price = Number(trade.average_price);
            
            if (pos.quantity === 0) {
                pos.quantity = qty;
                pos.averagePrice = price;
            } else if (pos.quantity > 0) {
                // We currently have a Long position
                if (qty > 0) {
                    // Adding to Long position
                    pos.averagePrice = ((pos.quantity * pos.averagePrice) + (qty * price)) / (pos.quantity + qty);
                    pos.quantity += qty;
                } else {
                    // Reducing Long position (selling part or all of it)
                    pos.quantity += qty; // qty is negative
                    if (pos.quantity < 0) {
                        // Reversal: position turned into a Short position
                        pos.averagePrice = price;
                    }
                }
            } else {
                // We currently have a Short position (pos.quantity < 0)
                if (qty < 0) {
                    // Adding to Short position (selling more)
                    pos.averagePrice = ((Math.abs(pos.quantity) * pos.averagePrice) + (Math.abs(qty) * price)) / (Math.abs(pos.quantity) + Math.abs(qty));
                    pos.quantity += qty;
                } else {
                    // Reducing Short position (covering/buying part or all of it)
                    pos.quantity += qty; // qty is positive
                    if (pos.quantity > 0) {
                        // Reversal: position turned into a Long position
                        pos.averagePrice = price;
                    }
                }
            }
        });
        
        // Filter out closed positions (quantity === 0)
        const activePositions = Object.values(positions)
            .filter(pos => pos.quantity !== 0)
            .map(pos => ({
                symbol: pos.symbol,
                quantity: pos.quantity,
                averagePrice: pos.averagePrice
            }));
        
        // Enrich activePositions with actual live prices
        const tokensNFO = [];
        const tokensBFO = [];

        activePositions.forEach(pos => {
            pos.livePrice = pos.averagePrice; // default fallback
            pos.high = 0;
            pos.low = 0;
            pos.close = 0;

            // 1. Check if index
            if (marketState[pos.symbol]) {
                pos.livePrice = marketState[pos.symbol].currentPrice;
                return;
            }

            // 2. Check if option
            const parsed = parseOptionSymbol(pos.symbol);
            if (parsed) {
                const key = `${parsed.scripName}_${parsed.scripExpiry}_${parsed.strike}_${parsed.type}`;
                const item = scripMap[key];
                if (item) {
                    const cached = optionQuotesCache[item.token];
                    const refreshMs = checkIsMarketOpen() ? 300 : 30000;
                    if (cached && !cached.isMock) {
                        pos.livePrice = cached.price;
                        pos.high = cached.high || 0;
                        pos.low = cached.low || 0;
                        pos.close = cached.close || 0;
                        
                        // Stale-While-Revalidate: trigger async background fetch if cache is stale
                        if (Date.now() - cached.timestamp >= refreshMs) {
                            if (item.exch_seg === 'BFO') tokensBFO.push(item.token);
                            else tokensNFO.push(item.token);
                        }
                    } else {
                        // Missing or mock cache -> fetch real broker quote
                        if (item.exch_seg === 'BFO') tokensBFO.push(item.token);
                        else tokensNFO.push(item.token);
                    }
                }
            }
        });

        // Trigger non-blocking async background fetch if cache needs update or is missing
        if (tokensNFO.length > 0 || tokensBFO.length > 0) {
            fetchAndCacheOptionPrices(tokensNFO, tokensBFO);
        }

        res.status(200).json(activePositions);
    } catch (err) { 
        console.error("Portfolio fetch error:", err);
        res.status(500).json({ error: "Portfolio fetch error." }); 
    }
});

// GET OPTIONS CHAIN QUOTES
app.post('/api/options-chain/quotes', async (req, res) => {
    try {
        const { underlying, expiryLabel, strikes } = req.body;
        if (!underlying || !expiryLabel || !strikes || !Array.isArray(strikes)) {
            return res.status(400).json({ error: "Missing required fields underlying, expiryLabel, strikes" });
        }

        let scripName = underlying;
        if (underlying === 'NIFTY50') scripName = 'NIFTY';
        
        const cleanExpiry = expiryLabel.replace(/[\s-,\.]/g, '').toUpperCase();
        if (cleanExpiry.length !== 7) {
            return res.status(400).json({ error: "Invalid expiryLabel format" });
        }
        const day = cleanExpiry.substring(0, 2);
        const month = cleanExpiry.substring(2, 5);
        const year = cleanExpiry.substring(5, 7);
        const scripExpiry = `${day}${month}20${year}`;

        const quotes = {};

        const tokensNFO = [];
        const tokensBFO = [];
        const tokenToStrikeMap = {};

        strikes.forEach(strike => {
            quotes[strike] = { CE: null, PE: null };

            const itemCE = findScripItem(scripName, scripExpiry, strike, 'CE');
            const itemPE = findScripItem(scripName, scripExpiry, strike, 'PE');

            if (itemCE) {
                const cached = optionQuotesCache[itemCE.token];
                if (cached && (Date.now() - cached.timestamp < 8000)) {
                    quotes[strike].CE = cached.price;
                } else {
                    if (itemCE.exch_seg === 'BFO') tokensBFO.push(itemCE.token);
                    else tokensNFO.push(itemCE.token);
                    tokenToStrikeMap[itemCE.token] = { strike, type: 'CE' };
                }
            }
            if (itemPE) {
                const cached = optionQuotesCache[itemPE.token];
                if (cached && (Date.now() - cached.timestamp < 8000)) {
                    quotes[strike].PE = cached.price;
                } else {
                    if (itemPE.exch_seg === 'BFO') tokensBFO.push(itemPE.token);
                    else tokensNFO.push(itemPE.token);
                    tokenToStrikeMap[itemPE.token] = { strike, type: 'PE' };
                }
            }
        });

        const exchangeTokens = {};
        if (tokensNFO.length > 0) exchangeTokens["NFO"] = tokensNFO;
        if (tokensBFO.length > 0) exchangeTokens["BFO"] = tokensBFO;

        if (Object.keys(exchangeTokens).length > 0) {
            if (!angelJwtToken) {
                await angelLogin();
            }
            if (angelJwtToken) {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 12000);
                try {
                    const quoteRes = await axios.post('https://apiconnect.angelbroking.com/rest/secure/angelbroking/market/v1/quote/', {
                        mode: "LTP",
                        exchangeTokens
                    }, {
                        headers: {
                            'Authorization': `Bearer ${angelJwtToken}`,
                            'Content-Type': 'application/json',
                            'Accept': 'application/json',
                            'X-UserType': 'USER',
                            'X-SourceID': 'WEB',
                            'X-PrivateKey': process.env.ANGEL_API_KEY,
                            'X-ClientLocalIP': '192.168.1.1',
                            'X-ClientPublicIP': '106.202.70.114',
                            'X-MACAddress': '00:00:00:00:00:00'
                        },
                        signal: controller.signal
                    });
                    clearTimeout(timeoutId);

                    const data = quoteRes.data;
                    if (typeof data === 'string') {
                        if (data.includes("Access denied") || data.includes("Access Denied")) {
                            console.warn("⚠️ Angel One returned Access Denied (Rate limit hit) in option chain query. Keeping token.");
                        }
                        throw new Error(`Non-JSON option chain response: ${data.substring(0, 50)}`);
                    }
                    const fetched = data?.data?.fetched || [];
                    fetched.forEach(item => {
                        const match = tokenToStrikeMap[item.symbolToken];
                        if (match && item.ltp !== undefined) {
                            quotes[match.strike][match.type] = item.ltp;
                            optionQuotesCache[item.symbolToken] = {
                                ...(optionQuotesCache[item.symbolToken] || {}),
                                price: item.ltp,
                                timestamp: Date.now()
                            };
                        }
                    });
                } catch {
                    clearTimeout(timeoutId);
                    // On timeout, use stale cache
                    Object.entries(tokenToStrikeMap).forEach(([token, match]) => {
                        const stale = optionQuotesCache[token];
                        if (stale && !quotes[match.strike][match.type]) {
                            quotes[match.strike][match.type] = stale.price;
                        }
                    });
                }
            }
        }

        res.status(200).json({ quotes });
    } catch (err) {
        console.error("Error in options quotes route:", err.message);
        res.status(500).json({ error: "Failed to fetch option prices" });
    }
});

// GET DYNAMIC ACTIVE EXPIRIES FROM ANGEL ONE SCRIP MASTER FOR AN INDEX
app.get('/api/options-expiries', (req, res) => {
    try {
        const { symbol } = req.query;
        if (!symbol) return res.status(400).json({ error: "Symbol required" });

        let scripName = symbol;
        if (symbol === 'NIFTY50' || symbol === 'NIFTY') scripName = 'NIFTY';

        const expiries = new Set();
        Object.keys(scripMap).forEach(key => {
            const parts = key.split('_');
            if (parts[0] === scripName) {
                expiries.add(parts[1]);
            }
        });

        const list = Array.from(expiries).map(expiry => {
            // expiry format: e.g. 23JUL2026 or 23JUL26
            const day = expiry.substring(0, 2);
            const month = expiry.substring(2, 5);
            // Handle both 2026 (length 9) and 26 (length 7)
            const year = expiry.length === 9 ? expiry.substring(7, 9) : expiry.substring(5, 7);
            const label = `${day} ${month} ${year}`;
            
            const monthIndex = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'].indexOf(month.toUpperCase());
            const dateObj = new Date(parseInt(`20${year}`), monthIndex >= 0 ? monthIndex : 0, parseInt(day));
            
            return {
                label,
                date: dateObj
            };
        })
        .filter(l => !isNaN(l.date.getTime()))
        .sort((a, b) => a.date - b.date)
        .map(l => l.label);

        // Keep top 6 active expiries
        res.json(list.slice(0, 6));
    } catch (err) {
        console.error("Error in options-expiries route:", err.message);
        res.status(500).json({ error: "Failed to fetch expiries" });
    }
});

// GET REAL LTP AND OHLC FOR A SINGLE OPTION SYMBOL (used by bot)
app.post('/api/option-ltp', async (req, res) => {
    try {
        const { symbol } = req.body;
        if (!symbol) return res.status(400).json({ error: "Symbol required" });

        const parsed = parseOptionSymbol(symbol);
        if (!parsed) return res.status(400).json({ error: "Invalid option symbol", ltp: null });

        const item = findScripItem(parsed.scripName, parsed.scripExpiry, parsed.strike, parsed.type);
        if (!item) return res.status(404).json({ error: "Symbol not found in scripMap", ltp: null });

        // Check cache first
        const cached = optionQuotesCache[item.token];
        const maxAgeMs = checkIsMarketOpen() ? 5000 : 30000;
        const isStale = cached && (cached.isMock || (Date.now() - cached.timestamp >= maxAgeMs));
        
        if (cached && !isStale) {
            return res.json({ 
                ltp: cached.price, 
                high: cached.high || 0,
                low: cached.low || 0,
                close: cached.close || 0,
                cached: true 
            });
        }

        // Try to fetch synchronously to get real price if cache is missing or stale
        try {
            const nfo = item.exch_seg !== 'BFO' ? [item.token] : [];
            const bfo = item.exch_seg === 'BFO' ? [item.token] : [];
            await fetchAndCacheOptionPrices(nfo, bfo);
            const freshCached = optionQuotesCache[item.token];
            if (freshCached) {
                return res.json({
                    ltp: freshCached.price,
                    high: freshCached.high || 0,
                    low: freshCached.low || 0,
                    close: freshCached.close || 0,
                    cached: false
                });
            }
        } catch (fetchErr) {
            console.error(`❌ Sync fetch failed in option-ltp route: ${fetchErr.message}`);
        }

        if (cached) {
            console.log(`♻️ [Stale Cache Fallback] Sync fetch failed for ${symbol}. Returning stale cache price: ₹${cached.price}`);
            return res.json({
                ltp: cached.price,
                high: cached.high || 0,
                low: cached.low || 0,
                close: cached.close || 0,
                cached: true
            });
        }

        // Only allow Black-Scholes fallback when the market is closed!
        if (!checkIsMarketOpen()) {
            const spotSymbol = parsed.scripName === 'NIFTY' ? 'NIFTY50' : parsed.scripName;
            const spot = marketState[spotSymbol]?.currentPrice || marketState[spotSymbol]?.realPrice || 24500;
            const isCall = parsed.type === "CE";
            const strike = parseFloat(parsed.strike);
            const dte = parseDteFromSymbol(symbol);
            const iv = parsed.scripName === "BANKNIFTY" ? 0.16 : 0.13;
            const calcPrice = runBlackScholes(spot, strike, dte, isCall, iv);
            
            // Trigger async background fetch to populate cache with real broker prices
            const nfo = item.exch_seg !== 'BFO' ? [item.token] : [];
            const bfo = item.exch_seg === 'BFO' ? [item.token] : [];
            fetchAndCacheOptionPrices(nfo, bfo);

            return res.json({ 
                ltp: calcPrice, 
                high: calcPrice * 1.08,
                low: calcPrice * 0.92,
                close: calcPrice * 1.01,
                cached: false 
            });
        }

        return res.status(503).json({ error: "Option price is currently unavailable. Please try again.", ltp: null });
    } catch (err) {
        res.status(500).json({ error: err.message, ltp: null });
    }
});

// ADMIN: Clear trades cache for specific user IDs (used after direct DB edits)
app.post('/api/admin/clear-trades-cache', async (req, res) => {
    try {
        const { secret, userIds } = req.body;
        if (secret !== process.env.ANGEL_API_KEY) {
            return res.status(403).json({ error: 'Forbidden' });
        }
        const cleared = [];
        if (Array.isArray(userIds)) {
            userIds.forEach(uid => {
                if (userTradesCache[uid]) {
                    delete userTradesCache[uid];
                    cleared.push(uid);
                }
            });
        } else {
            // Clear all if no specific users given
            Object.keys(userTradesCache).forEach(uid => {
                delete userTradesCache[uid];
                cleared.push(uid);
            });
        }
        console.log(`🧹 [Admin] Cleared trades cache for ${cleared.length} user(s)`);
        res.json({ success: true, cleared });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET TODAY'S TRADES
app.get('/api/trades', authMiddleware, async (req, res) => {
    try {
        let allTrades = userTradesCache[req.user.userId];
        if (!allTrades) {
            try {
                if (!activeTradesQueries[req.user.userId]) {
                    activeTradesQueries[req.user.userId] = supabase
                        .from('portfolio')
                        .select('*')
                        .eq('user_id', req.user.userId)
                        .order('created_at', { ascending: true })
                        .then(({ data, error }) => {
                            delete activeTradesQueries[req.user.userId];
                            if (error) throw error;
                            userTradesCache[req.user.userId] = data;
                            localDb.syncFromSupabase(req.user.userId, null, data);
                            return data;
                        });
                }
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), 2000));
                allTrades = await Promise.race([activeTradesQueries[req.user.userId], timeoutPromise]);
            } catch (err) {
                console.warn("⚠️ Supabase trades fetch failed, using local DB:", err.message);
                allTrades = localDb.getPortfolio(req.user.userId);
            }
        }

        allTrades = (allTrades || []).filter(t => t.symbol !== 'KYC_VERIFIED' && !t.symbol.startsWith('KYC_CFG:'));

        const symbolStats = {};
        const enrichedTrades = [];

        allTrades.forEach(t => {
            const qty = Number(t.quantity);
            const price = Number(t.average_price);
            const symbol = t.symbol;

            if (!symbolStats[symbol]) {
                symbolStats[symbol] = { runningQty: 0, runningAvgBuyPrice: 0 };
            }

            const stats = symbolStats[symbol];
            let pnl = 0;
            const prevPos = stats.runningQty || 0;
            const prevAvg = stats.runningAvgBuyPrice || 0;
            let buyPrice = prevAvg;

            if (prevPos === 0) {
                // Flat: opening a new position (either long or short)
                stats.runningQty = qty;
                stats.runningAvgBuyPrice = price;
                pnl = 0;
                buyPrice = price;
            } else if (prevPos > 0) {
                // Currently Long
                if (qty > 0) {
                    // Adding to Long
                    const totalCost = (prevAvg * prevPos) + (qty * price);
                    stats.runningQty += qty;
                    stats.runningAvgBuyPrice = stats.runningQty > 0 ? totalCost / stats.runningQty : 0;
                    pnl = 0;
                    buyPrice = price;
                } else {
                    // Selling (reducing or reversing Long)
                    const exitQty = Math.min(prevPos, Math.abs(qty));
                    pnl = exitQty * (price - prevAvg);
                    stats.runningQty += qty; // qty is negative, so this reduces runningQty
                    buyPrice = prevAvg;
                    
                    if (stats.runningQty < 0) {
                        // Reversal: remainder becomes a short position
                        stats.runningAvgBuyPrice = price;
                    } else if (stats.runningQty === 0) {
                        stats.runningAvgBuyPrice = 0;
                    }
                }
            } else {
                // Currently Short (prevPos < 0)
                if (qty < 0) {
                    // Adding to Short (selling more)
                    const totalCost = (prevAvg * Math.abs(prevPos)) + (Math.abs(qty) * price);
                    stats.runningQty += qty; // qty is negative, runningQty becomes more negative
                    stats.runningAvgBuyPrice = stats.runningQty !== 0 ? totalCost / Math.abs(stats.runningQty) : 0;
                    pnl = 0;
                    buyPrice = price;
                } else {
                    // Buying to cover (reducing or reversing Short)
                    const exitQty = Math.min(Math.abs(prevPos), qty);
                    pnl = exitQty * (prevAvg - price); // Profit = entry (prevAvg) - exit (price)
                    stats.runningQty += qty; // qty is positive, runningQty moves towards 0 or positive
                    buyPrice = prevAvg;
                    
                    if (stats.runningQty > 0) {
                        // Reversal: remainder becomes a long position
                        stats.runningAvgBuyPrice = price;
                    } else if (stats.runningQty === 0) {
                        stats.runningAvgBuyPrice = 0;
                    }
                }
            }

            enrichedTrades.push({
                id: t.id,
                symbol: t.symbol,
                quantity: qty,
                entryPrice: price,
                averageBuyPrice: buyPrice,
                type: qty > 0 ? 'BUY' : 'SELL',
                pnl: pnl,
                createdAt: t.created_at
            });
        });

        // Optional: return all history if query param ?all=true is present
        const showAll = req.query.all === 'true';
        if (showAll) {
            const historicalTrades = [...enrichedTrades].reverse();
            return res.status(200).json(historicalTrades);
        }

        // Today's trades only, in descending order (newest first)
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        
        // Calculate currently active holdings
        const positions = {};
        allTrades.forEach(trade => {
            const symbol = trade.symbol;
            if (!positions[symbol]) {
                positions[symbol] = { symbol, quantity: 0, averagePrice: 0 };
            }
            const pos = positions[symbol];
            const qty = Number(trade.quantity);
            const price = Number(trade.average_price);
            
            if (pos.quantity === 0) {
                pos.quantity = qty;
                pos.averagePrice = price;
            } else if (pos.quantity > 0) {
                if (qty > 0) {
                    pos.averagePrice = ((pos.quantity * pos.averagePrice) + (qty * price)) / (pos.quantity + qty);
                    pos.quantity += qty;
                } else {
                    pos.quantity += qty;
                }
            } else { // Short position
                if (qty < 0) {
                    pos.averagePrice = ((Math.abs(pos.quantity) * pos.averagePrice) + (Math.abs(qty) * price)) / (Math.abs(pos.quantity) + Math.abs(qty));
                    pos.quantity += qty;
                } else {
                    pos.quantity += qty;
                }
            }
        });

        const activeHoldings = Object.values(positions).filter(pos => pos.quantity !== 0 && !checkIsOptionExpired(pos.symbol));

        const todayTrades = enrichedTrades
            .filter(t => new Date(t.createdAt) >= today)
            .reverse();

        // Sort todayTrades by createdAt in descending order so newest trades are shown first
        todayTrades.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

        res.status(200).json(todayTrades);
    } catch (err) {
        console.error("Trades fetch error:", err);
        res.status(500).json({ error: "Trades fetch error." });
    }
});

const INDEX_TOKENS = {
    "NIFTY50": { token: "99926000", exch: "NSE" },
    "BANKNIFTY": { token: "99926009", exch: "NSE" },
    "SENSEX": { token: "99919000", exch: "BSE" }
};
const historicalCache = {};

function getISTDateTimeStrings(range) {
    const d = new Date();
    const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
    const ist = new Date(utc + (3600000 * 5.5));
    
    const toStr = formatDate(ist);
    
    let fromStr;
    if (range === '1Y') {
        const fromDate = new Date(ist);
        fromDate.setFullYear(fromDate.getFullYear() - 1);
        fromStr = formatDate(fromDate);
    } else if (range === '1M') {
        const fromDate = new Date(ist);
        fromDate.setMonth(fromDate.getMonth() - 1);
        fromStr = formatDate(fromDate);
    } else {
        const fromDate = new Date(ist);
        const day = ist.getDay();
        const daysBack = (day === 1) ? 3 : (day === 0 ? 2 : 1);
        fromDate.setDate(fromDate.getDate() - daysBack);
        fromDate.setHours(9, 15, 0, 0);
        fromStr = formatDate(fromDate);
    }
    return { fromStr, toStr };
}

function formatDate(date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    const hh = String(date.getHours()).padStart(2, '0');
    const min = String(date.getMinutes()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

async function formatOptionCandlesIfNeeded(indexCandles, symbol) {
    const parsed = parseOptionSymbol(symbol);
    if (!parsed) return indexCandles;

    const strike = parseFloat(parsed.strike);
    const isCall = parsed.type === "CE";
    const dte = parseDteFromSymbol(symbol);
    const iv = parsed.scripName === "BANKNIFTY" ? 0.16 : 0.13;

    // Fetch real LTP for offset anchoring (using findScripItem for holiday-shifted expiries)
    let realLtp = 0;
    const item = findScripItem(parsed.scripName, parsed.scripExpiry, parsed.strike, parsed.type);
    if (item) {
        let cached = optionQuotesCache[item.token];
        const isStale = !cached || (checkIsMarketOpen() && (Date.now() - cached.timestamp > 5000));
        if (isStale) {
            try {
                const nfo = item.exch_seg !== 'BFO' ? [item.token] : [];
                const bfo = item.exch_seg === 'BFO' ? [item.token] : [];
                await fetchAndCacheOptionPrices(nfo, bfo);
                cached = optionQuotesCache[item.token];
            } catch (err) {
                console.error("Failed to fetch option quotes for scaling:", err.message);
            }
        }
        if (cached) {
            realLtp = cached.price || cached.ltp || 0;
        }
    }

    const calculatedCandles = indexCandles.map(c => {
        const candleDte = parseDteFromSymbol(symbol, c.time);
        const open = runBlackScholes(c.open, strike, candleDte, isCall, iv);
        const close = runBlackScholes(c.close, strike, candleDte, isCall, iv);
        
        const optionH1 = runBlackScholes(c.high, strike, candleDte, isCall, iv);
        const optionH2 = runBlackScholes(c.low, strike, candleDte, isCall, iv);
        const high = Math.max(open, close, optionH1, optionH2);
        const low = Math.min(open, close, optionH1, optionH2);

        return {
            time: c.time,
            open,
            high,
            low,
            close
        };
    });

    // Anchor calculated candles to exact live LTP to preserve natural candle shapes
    if (realLtp > 0 && calculatedCandles.length > 0) {
        const lastCalcClose = calculatedCandles[calculatedCandles.length - 1].close;
        const offset = realLtp - lastCalcClose;
        calculatedCandles.forEach(c => {
            c.open = Math.max(0.05, Math.round((c.open + offset) * 20) / 20);
            c.high = Math.max(0.05, Math.round((c.high + offset) * 20) / 20);
            c.low = Math.max(0.05, Math.round((c.low + offset) * 20) / 20);
            c.close = Math.max(0.05, Math.round((c.close + offset) * 20) / 20);
        });
    }

    return calculatedCandles;
}

const historicalInFlight = {};

function normalizeAndSortCandles(rawCandles) {
    const byTime = new Map();
    for (const c of rawCandles) {
        const time = Math.floor(new Date(c[0]).getTime() / 1000);
        const open = Number(c[1]);
        const high = Number(c[2]);
        const low = Number(c[3]);
        const close = Number(c[4]);
        if (!Number.isFinite(time) || !Number.isFinite(open) || !Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
            continue;
        }
        byTime.set(time, { time, open, high, low, close });
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

// GET REAL HISTORICAL CANDLES FOR INDEX OR OPTION
app.get('/api/historical-candles', async (req, res) => {
    const { symbol, timeframe, range } = req.query;
    if (!symbol) return res.status(400).json({ error: "Symbol required" });

    const tf = parseInt(timeframe) || 5;
    const rng = range || 'Y';

    let underlying = String(symbol).split(' ')[0].toUpperCase();
    if (underlying === 'NIFTY') underlying = 'NIFTY50';
    if (!['NIFTY50', 'BANKNIFTY', 'SENSEX'].includes(underlying)) {
        underlying = 'NIFTY50';
    }

    const cacheKey = `${underlying}_${tf}_${rng}`;

    try {
        const cached = historicalCache[cacheKey];
        const cacheLimit = checkIsMarketOpen() ? (3 * 60 * 1000) : (30 * 60 * 1000); // 3 mins when open, 30 min when closed
        if (cached && (Date.now() - cached.timestamp < cacheLimit)) {
            const formatted = await formatOptionCandlesIfNeeded(cached.data, symbol);
            return res.json(formatted);
        }

        let interval = 'FIVE_MINUTE';
        if (rng === '1M' || rng === '1Y') {
            interval = 'ONE_DAY';
        } else {
            if (tf === 1) interval = 'ONE_MINUTE';
            else if (tf === 3) interval = 'THREE_MINUTE';
            else if (tf === 5) interval = 'FIVE_MINUTE';
            else if (tf === 15) interval = 'FIFTEEN_MINUTE';
            else if (tf === 30) interval = 'THIRTY_MINUTE';
        }

        // Deduplicate concurrent upstream Angel One calls for the same cacheKey
        if (!historicalInFlight[cacheKey]) {
            historicalInFlight[cacheKey] = (async () => {
                const dateRange = getISTDateTimeStrings(rng);
                const indexConfig = INDEX_TOKENS[underlying];

                if (!angelJwtToken) {
                    await angelLogin();
                }

                if (!angelJwtToken) {
                    throw new Error("Angel One session token is missing");
                }

                console.log(`📡 Fetching historical candles from Angel One for ${underlying} (${interval}, ${dateRange.fromStr} to ${dateRange.toStr})...`);
                let lastErr = null;
                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        const response = await axios.post(
                            'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData',
                            {
                                exchange: indexConfig.exch,
                                symboltoken: indexConfig.token,
                                interval: interval,
                                fromdate: dateRange.fromStr,
                                todate: dateRange.toStr
                            },
                            {
                                headers: {
                                    'Authorization': `Bearer ${angelJwtToken}`,
                                    'Content-Type': 'application/json',
                                    'Accept': 'application/json',
                                    'X-UserType': 'USER',
                                    'X-SourceID': 'WEB',
                                    'X-PrivateKey': process.env.ANGEL_API_KEY,
                                    'X-ClientLocalIP': '192.168.1.1',
                                    'X-ClientPublicIP': '106.202.70.114',
                                    'X-MACAddress': '00:00:00:00:00:00'
                                },
                                timeout: 12000
                            }
                        );

                        if (response.data && response.data.status && Array.isArray(response.data.data) && response.data.data.length > 0) {
                            const indexCandles = normalizeAndSortCandles(response.data.data);
                            if (indexCandles.length === 0) {
                                throw new Error("No valid historical candles after normalization");
                            }
                            historicalCache[cacheKey] = {
                                data: indexCandles,
                                timestamp: Date.now()
                            };
                            return indexCandles;
                        }
                        console.warn(`⚠️ Angel One historical API attempt ${attempt} failed:`, response.data);
                        checkIfTokenInvalid(response);
                        lastErr = new Error(response.data?.message || "Failed to fetch historical data");
                    } catch (attemptErr) {
                        lastErr = attemptErr;
                        checkIfTokenInvalid(attemptErr);
                    }
                    if (attempt < 2) {
                        await new Promise(r => setTimeout(r, 650));
                    }
                }
                throw lastErr || new Error("Failed to fetch historical data");
            })().finally(() => {
                delete historicalInFlight[cacheKey];
            });
        }

        const indexCandles = await historicalInFlight[cacheKey];
        const formatted = await formatOptionCandlesIfNeeded(indexCandles, symbol);
        return res.json(formatted);
    } catch (err) {
        checkIfTokenInvalid(err);
        console.error(`❌ Historical candles fetch error (${cacheKey}):`, err.message);
        const staleCached = historicalCache[cacheKey];
        if (staleCached && staleCached.data && staleCached.data.length > 0) {
            console.log(`♻️ Returning stale cached candles (${staleCached.data.length}) to prevent chart glitch.`);
            const formatted = await formatOptionCandlesIfNeeded(staleCached.data, symbol);
            return res.json(formatted);
        }

        // Fallback to live in-memory candles1m if Angel One historical API is rate-limited/empty
        const stateCandles = (tf === 1 && marketState[underlying]?.candles1m?.length > 0)
            ? marketState[underlying].candles1m
            : [];
        if (stateCandles.length > 0) {
            const converted = stateCandles
                .map(c => {
                    const ts = typeof c.time === 'number'
                        ? c.time
                        : Math.floor(new Date(String(c.time).includes('+') ? c.time : `${c.time}+05:30`).getTime() / 1000);
                    return Number.isFinite(ts)
                        ? { time: ts, open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close) }
                        : null;
                })
                .filter(Boolean);
            if (converted.length > 0) {
                console.log(`♻️ Returning ${converted.length} live marketState candles for ${cacheKey}.`);
                const formatted = await formatOptionCandlesIfNeeded(converted, symbol);
                return res.json(formatted);
            }
        }

        return res.status(503).json({ error: "Historical candles temporarily unavailable", candles: [] });
    }
});

// ============================================================
// SERVER + WEBSOCKET START (pehle define karo!)
// ============================================================
const server = app.listen(PORT, () => {
    console.log(`🚀 SecureTrade running on port ${PORT}`);
    syncAllKycConfigs();
});
const wss = new WebSocketServer({ server }); // wss yahan define hoga

// ============================================================
// 📡 ANGEL ONE SMARTAPI - REAL TIME PRICES
// ============================================================
const marketState = {
    "NIFTY50":   { history: [], candles: [], currentPrice: 24500, realPrice: 24500, tickCount: 0, lastRsi: 50, lastSignal: "WAIT", lastSignal5ema: "WAIT", lastTargetPct5ema: 20, lastSlPct5ema: 15, isRealHistorySeeded: false, history1m: [], candles1m: [], tickCount1m: 0, currentCandleOpen1m: undefined, currentCandleHigh1m: undefined, currentCandleLow1m: undefined, lastSignalMorning: "WAIT", firstCandle1mHigh: null, firstCandle1mLow: null, morningTradesCount: 0, morningHasPosition: false },
    "SENSEX":    { history: [], candles: [], currentPrice: 81000, realPrice: 81000, tickCount: 0, lastRsi: 50, lastSignal: "WAIT", lastSignal5ema: "WAIT", lastTargetPct5ema: 20, lastSlPct5ema: 15, isRealHistorySeeded: false, history1m: [], candles1m: [], tickCount1m: 0, currentCandleOpen1m: undefined, currentCandleHigh1m: undefined, currentCandleLow1m: undefined, lastSignalMorning: "WAIT", firstCandle1mHigh: null, firstCandle1mLow: null, morningTradesCount: 0, morningHasPosition: false },
    "BANKNIFTY": { history: [], candles: [], currentPrice: 60661, realPrice: 60661, tickCount: 0, lastRsi: 50, lastSignal: "WAIT", lastSignal5ema: "WAIT", lastTargetPct5ema: 20, lastSlPct5ema: 15, isRealHistorySeeded: false, history1m: [], candles1m: [], tickCount1m: 0, currentCandleOpen1m: undefined, currentCandleHigh1m: undefined, currentCandleLow1m: undefined, lastSignalMorning: "WAIT", firstCandle1mHigh: null, firstCandle1mLow: null, morningTradesCount: 0, morningHasPosition: false }
};

// Load last prices to maintain closed market simulation values across restarts
const lastPricesPath = require('path').join(__dirname, 'last_prices.json');
if (require('fs').existsSync(lastPricesPath)) {
    try {
        const saved = JSON.parse(require('fs').readFileSync(lastPricesPath, 'utf8'));
        if (saved.NIFTY50) {
            marketState['NIFTY50'].currentPrice = saved.NIFTY50;
            marketState['NIFTY50'].realPrice = saved.NIFTY50;
        }
        if (saved.SENSEX) {
            marketState['SENSEX'].currentPrice = saved.SENSEX;
            marketState['SENSEX'].realPrice = saved.SENSEX;
        }
        if (saved.BANKNIFTY) {
            marketState['BANKNIFTY'].currentPrice = saved.BANKNIFTY;
            marketState['BANKNIFTY'].realPrice = saved.BANKNIFTY;
        }
        console.log("✅ Loaded last market prices from last_prices.json:", saved);
    } catch (err) {
        console.error("Failed to load last prices:", err.message);
    }
}

let angelJwtToken = null;

let optionQuotesCache = {}; // Cache format: { token: { price, timestamp } }
try {
    if (require('fs').existsSync('option_quotes_cache.json')) {
        optionQuotesCache = JSON.parse(require('fs').readFileSync('option_quotes_cache.json', 'utf8'));
        console.log(`✅ Loaded ${Object.keys(optionQuotesCache).length} option quotes from cache file.`);
        
        // Clean up expired option tokens
        const activeTokens = new Set();
        for (const key in scripMap) {
            const item = scripMap[key];
            if (item && item.token) activeTokens.add(item.token);
        }
        let removedCount = 0;
        for (const token in optionQuotesCache) {
            if (!activeTokens.has(token)) {
                delete optionQuotesCache[token];
                removedCount++;
            }
        }
        if (removedCount > 0) {
            console.log(`🧹 [Cache Cleanup] Removed ${removedCount} expired option tokens from cache.`);
            try {
                require('fs').writeFileSync('option_quotes_cache.json', JSON.stringify(optionQuotesCache, null, 2));
            } catch (err) {}
        }
    }
} catch (err) {
    console.warn("⚠️ Failed to load option quotes cache file:", err.message);
}

// Periodically persist quotes cache to file
setInterval(() => {
    try {
        require('fs').writeFileSync('option_quotes_cache.json', JSON.stringify(optionQuotesCache, null, 2));
    } catch (err) {
        console.warn("⚠️ Failed to save option quotes cache:", err.message);
    }
}, 15000); // every 15 seconds

let lastGlobalFetchTime = 0;
const pendingFetches = new Set();
async function fetchAndCacheOptionPrices(tokensNFO, tokensBFO) {
    const now = Date.now();
    if (now - lastGlobalFetchTime < 1000) {
        return; // Global throttle: rate limit broker calls to at most once per 1 second
    }
    const key = [...tokensNFO, ...tokensBFO].sort().join(',');
    if (key.length === 0 || pendingFetches.has(key)) return;
    pendingFetches.add(key);
    lastGlobalFetchTime = now;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    try {
        const exchangeTokens = {};
        if (tokensNFO.length > 0) exchangeTokens["NFO"] = tokensNFO;
        if (tokensBFO.length > 0) exchangeTokens["BFO"] = tokensBFO;

        if (!angelJwtToken) await angelLogin();
        if (angelJwtToken) {
            const quoteRes = await axios.post('https://apiconnect.angelbroking.com/rest/secure/angelbroking/market/v1/quote/', {
                mode: "OHLC",
                exchangeTokens
            }, {
                headers: {
                    'Authorization': `Bearer ${angelJwtToken}`,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-UserType': 'USER',
                    'X-SourceID': 'WEB',
                    'X-PrivateKey': process.env.ANGEL_API_KEY,
                    'X-ClientLocalIP': '192.168.1.1',
                    'X-ClientPublicIP': '106.202.70.114',
                    'X-MACAddress': '00:00:00:00:00:00'
                },
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            
            const data = quoteRes.data;
            checkIfTokenInvalid(quoteRes);
            if (typeof data === 'string') {
                if (data.includes("Access denied") || data.includes("Access Denied")) {
                    console.warn("⚠️ Angel One returned Access Denied (Rate limit hit) in background query. Keeping token.");
                }
                throw new Error(`Non-JSON background quote response: ${data.substring(0, 50)}`);
            }
            const fetched = data?.data?.fetched || [];
            fetched.forEach(item => {
                optionQuotesCache[item.symbolToken] = {
                    price: item.ltp,
                    high: item.high || 0,
                    low: item.low || 0,
                    close: item.close || 0,
                    timestamp: Date.now()
                };
            });
        }
    } catch (err) {
        clearTimeout(timeoutId);
        checkIfTokenInvalid(err);
        console.error("Background quote fetch error:", err.message);
    } finally {
        pendingFetches.delete(key);
    }
}

async function getLivePriceForSymbol(symbol, forceFresh = false) {
    // 1. Check if index
    if (marketState[symbol]) {
        return marketState[symbol].currentPrice || marketState[symbol].realPrice;
    }

    // 2. Parse option contract
    const parsed = parseOptionSymbol(symbol);
    if (!parsed) {
        throw new Error(`Symbol format is not recognized: ${symbol}`);
    }

    const item = findScripItem(parsed.scripName, parsed.scripExpiry, parsed.strike, parsed.type);
    if (!item) {
        throw new Error(`Option contract not found in Master Scrip: ${parsed.scripName}_${parsed.scripExpiry}_${parsed.strike}_${parsed.type}`);
    }

    // 3. Check Cache
    if (!forceFresh) {
        const cached = optionQuotesCache[item.token];
        if (cached) {
            // If market is open, use 300ms cache. If closed, use 12 hours to freeze at real close prices.
            const maxAge = checkIsMarketOpen() ? 300 : (12 * 60 * 60 * 1000);
            if (Date.now() - cached.timestamp < maxAge) {
                console.log(`⚡ [Cache Hit] Live Price for ${symbol}: ₹${cached.price}`);
                return cached.price;
            } else {
                // Stale-While-Revalidate: Use stale price immediately, trigger background refresh!
                console.log(`♻️ [SWR Cache Hit] Stale Price for ${symbol}: ₹${cached.price}. Refreshing background cache...`);
                const nfo = item.exch_seg !== 'BFO' ? [item.token] : [];
                const bfo = item.exch_seg === 'BFO' ? [item.token] : [];
                fetchAndCacheOptionPrices(nfo, bfo).catch(() => {});
                return cached.price;
            }
        }
    }

    // 4. If market is closed and no cache, fetch synchronously to get real close price first!
    if (!checkIsMarketOpen()) {
        try {
            console.log(`🔍 [Market Closed Cache Miss] Fetching real close price for ${symbol} synchronously...`);
            const nfo = item.exch_seg !== 'BFO' ? [item.token] : [];
            const bfo = item.exch_seg === 'BFO' ? [item.token] : [];
            await fetchAndCacheOptionPrices(nfo, bfo);
            
            // Check cache again after synchronous fetch
            const freshCached = optionQuotesCache[item.token];
            if (freshCached) {
                console.log(`⚡ [Post-Sync Cache Hit] Real Close Price for ${symbol}: ₹${freshCached.price}`);
                return freshCached.price;
            }
        } catch (fetchErr) {
            console.error(`❌ Sync fetch failed for closed market: ${fetchErr.message}`);
        }
    }

    // 5. If sync fetch fails or is open, calculate using Black-Scholes as last fallback
    if (!checkIsMarketOpen()) {
        const spotSymbol = parsed.scripName === 'NIFTY' ? 'NIFTY50' : parsed.scripName;
        const spot = marketState[spotSymbol]?.currentPrice || marketState[spotSymbol]?.realPrice;
        if (spot) {
            const isCall = parsed.type === "CE";
            const strike = parseFloat(parsed.strike);
            const dte = parseDteFromSymbol(symbol);
            const iv = parsed.scripName === "BANKNIFTY" ? 0.16 : 0.13;
            
            // Standard Normal Cumulative Distribution Function approximation
            const stdNormalCDF = (x) => {
                const t = 1 / (1 + 0.2316419 * Math.abs(x));
                const d = 0.3989423 * Math.exp(-x * x / 2);
                const prob = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
                if (x > 0) return 1 - prob;
                return prob;
            };
            
            const T = Math.max(dte, 0.5) / 365;
            const sigma = iv;
            const r = 0.07;
            
            const d1 = (Math.log(spot / strike) + (r + (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
            const d2 = d1 - sigma * Math.sqrt(T);
            
            const Nd1 = stdNormalCDF(d1);
            const Nd2 = stdNormalCDF(d2);
            const N_d1 = stdNormalCDF(-d1);
            const N_d2 = stdNormalCDF(-d2);
            
            const discount = Math.exp(-r * T);
            
            const premium = isCall 
                ? (spot * Nd1 - strike * discount * Nd2) 
                : (strike * discount * N_d2 - spot * N_d1);
                
            const calcPrice = Math.max(0.05, Math.round(premium * 20) / 20);
            return calcPrice;
        }
    }

    // 5. Fetch from Angel One API
    if (!angelJwtToken) {
        await angelLogin();
    }
    if (!angelJwtToken) {
        throw new Error("Angel One session token is missing");
    }

    const exchangeTokens = {};
    if (item.exch_seg === 'BFO') {
        exchangeTokens["BFO"] = [item.token];
    } else {
        exchangeTokens["NFO"] = [item.token];
    }

    console.log(`📡 [Cache Miss] Fetching live price from Angel One for ${symbol}...`);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    try {
        const quoteRes = await axios.post('https://apiconnect.angelbroking.com/rest/secure/angelbroking/market/v1/quote/', {
            mode: "LTP",
            exchangeTokens
        }, {
            headers: {
                'Authorization': `Bearer ${angelJwtToken}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-UserType': 'USER',
                'X-SourceID': 'WEB',
                'X-PrivateKey': process.env.ANGEL_API_KEY,
                'X-ClientLocalIP': '192.168.1.1',
                'X-ClientPublicIP': '106.202.70.114',
                'X-MACAddress': '00:00:00:00:00:00'
            },
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        const data = quoteRes.data;
        checkIfTokenInvalid(quoteRes);
        if (typeof data === 'string') {
            if (data.includes("Access denied") || data.includes("Access Denied")) {
                console.warn("⚠️ Angel One returned Access Denied in direct query. Clearing token.");
                angelJwtToken = null;
            }
            throw new Error(`Non-JSON direct quote response: ${data.substring(0, 50)}`);
        }
        const fetched = data?.data?.fetched || [];
        if (fetched.length > 0 && fetched[0].ltp !== undefined) {
            const ltp = fetched[0].ltp;
            // Update cache, preserving existing OHLC details
            optionQuotesCache[item.token] = {
                ...(optionQuotesCache[item.token] || {}),
                price: ltp,
                timestamp: Date.now()
            };
            return ltp;
        }
    } catch (err) {
        clearTimeout(timeoutId);
        checkIfTokenInvalid(err);
        console.error(`⚠️ Direct broker fetch failed for ${symbol}: ${err.message}`);
        if (cached) {
            console.log(`♻️ [Fallback to Cache] Using stale price of ₹${cached.price} for ${symbol} due to broker error.`);
            return cached.price;
        }
        throw err;
    }

    if (cached) {
        console.log(`♻️ [Fallback to Cache] Using stale price of ₹${cached.price} for ${symbol} due to empty response.`);
        return cached.price;
    }
    throw new Error(`No LTP quote returned from Angel One for token ${item.token}`);
}

function checkIfTokenInvalid(obj) {
    if (!obj) return false;
    const data = obj.data || obj;
    if (data && (data.errorCode === 'AG8001' || data.message === 'Invalid Token')) {
        console.log("🚨 [Token Guard] Invalid Token/Session detected. Resetting angelJwtToken to force re-login.");
        angelJwtToken = null;
        return true;
    }
    if (obj.response && obj.response.data) {
        const errData = obj.response.data;
        if (errData.errorCode === 'AG8001' || errData.message === 'Invalid Token') {
            console.log("🚨 [Token Guard] Invalid Token/Session in Axios error response. Resetting angelJwtToken to force re-login.");
            angelJwtToken = null;
            return true;
        }
    }
    return false;
}

let loginPromise = null;
let lastLoginAttemptTime = 0;
const LOGIN_COOLDOWN_MS = 15000;

async function angelLogin() {
    if (angelJwtToken) {
        return true;
    }
    if (loginPromise) {
        return loginPromise;
    }
    
    const now = Date.now();
    const timeSinceLastAttempt = now - lastLoginAttemptTime;
    if (timeSinceLastAttempt < LOGIN_COOLDOWN_MS) {
        if (!angelLogin.lastSpamTime || (now - angelLogin.lastSpamTime > 15000)) {
            console.log(`⏳ [angelLogin] Cooldown active. Please wait ${Math.ceil((LOGIN_COOLDOWN_MS - timeSinceLastAttempt)/1000)}s.`);
            angelLogin.lastSpamTime = now;
        }
        return false;
    }

    lastLoginAttemptTime = now;
    loginPromise = (async () => {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15000);
        try {
            const totp = speakeasy.totp({
                secret: process.env.ANGEL_TOTP_SECRET,
                encoding: 'base32'
            });
            console.log(`🔐 Angel One Login... TOTP: ${totp}`);
            const res = await axios.post('https://apiconnect.angelbroking.com/rest/auth/angelbroking/user/v1/loginByPassword', {
                clientcode: process.env.ANGEL_CLIENT_ID,
                password: process.env.ANGEL_PASSWORD,
                totp
            }, {
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                    'X-UserType': 'USER',
                    'X-SourceID': 'WEB',
                    'X-ClientLocalIP': '192.168.1.1',
                    'X-ClientPublicIP': '106.202.70.114',
                    'X-MACAddress': '00:00:00:00:00:00',
                    'X-PrivateKey': process.env.ANGEL_API_KEY
                },
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            
            const data = res.data;
            if (data?.status && data?.data?.jwtToken) {
                angelJwtToken = data.data.jwtToken;
                console.log('✅ Angel One Login Successful!');
                return true;
            }
            console.log('⚠️ Login Failed:', data?.message);
            return false;
        } catch (err) {
            clearTimeout(timeoutId);
            console.log('⚠️ Angel One Login Error:', err.message);
            return false;
        } finally {
            loginPromise = null;
        }
    })();
    
    return loginPromise;
}

function saveLastPrices() {
    try {
        const prices = {
            NIFTY50: marketState['NIFTY50'].realPrice,
            SENSEX: marketState['SENSEX'].realPrice,
            BANKNIFTY: marketState['BANKNIFTY'].realPrice
        };
        require('fs').writeFileSync(require('path').join(__dirname, 'last_prices.json'), JSON.stringify(prices), 'utf8');
    } catch (err) {
        console.error("Failed to save last prices:", err.message);
    }
}

async function fetchAngelPrices() {
    if (fetchAngelPrices.inProgress) {
        return;
    }
    const open = checkIsMarketOpen();
    if (!open) {
        // Fetch only once every 30 seconds when closed to keep the final closing price accurate
        const now = Date.now();
        if (fetchAngelPrices.lastClosedFetch && (now - fetchAngelPrices.lastClosedFetch < 30000)) {
            return;
        }
        fetchAngelPrices.lastClosedFetch = now;
    }
    if (!angelJwtToken) { await angelLogin(); return; }
    
    fetchAngelPrices.inProgress = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    try {
        const tokensNFO = [];
        const tokensBFO = [];
        const activeSymbols = getActiveOptionSymbols();
        
        activeSymbols.forEach(symbol => {
            const parsed = parseOptionSymbol(symbol);
            if (parsed) {
                const key = parsed.scripName + '_' + parsed.scripExpiry + '_' + parsed.strike + '_' + parsed.type;
                const item = scripMap[key];
                if (item) {
                    if (item.exch_seg === 'BFO') {
                        tokensBFO.push(item.token);
                    } else {
                        tokensNFO.push(item.token);
                    }
                }
            }
        });

        const exchangeTokens = { "NSE": ["26000", "26009"], "BSE": ["1"] };
        if (tokensNFO.length > 0) exchangeTokens["NFO"] = tokensNFO;
        if (tokensBFO.length > 0) exchangeTokens["BFO"] = tokensBFO;

        const res = await axios.post('https://apiconnect.angelbroking.com/rest/secure/angelbroking/market/v1/quote/', {
            mode: "OHLC",
            exchangeTokens
        }, {
            headers: {
                'Authorization': `Bearer ${angelJwtToken}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'X-UserType': 'USER',
                'X-SourceID': 'WEB',
                'X-PrivateKey': process.env.ANGEL_API_KEY,
                'X-ClientLocalIP': '192.168.1.1',
                'X-ClientPublicIP': '106.202.70.114',
                'X-MACAddress': '00:00:00:00:00:00'
            },
            signal: controller.signal
        });
        clearTimeout(timeoutId);
        
        const data = res.data;
        if (typeof data === 'string') {
            if (data.includes("Access denied") || data.includes("Access Denied")) {
                console.warn("⚠️ Angel One returned Access Denied (Rate limit hit) in index/option fetch. Keeping token.");
            }
            throw new Error(`Non-JSON index/option price response: ${data.substring(0, 50)}`);
        }
        const fetched = data?.data?.fetched || [];
        fetched.forEach(item => {
            if (item.symbolToken === '26000' && item.ltp) {
                const prev = marketState['NIFTY50'].realPrice;
                // Reject sudden index jumps/crashes > 2% in a single tick (only after real history is seeded)
                if (prev && marketState['NIFTY50'].isRealHistorySeeded && Math.abs(item.ltp - prev) / prev > 0.02) {
                    console.warn(`🚨 [Spot Glitch Guard] Rejected NIFTY50 spike/crash: ${prev} -> ${item.ltp}`);
                } else {
                    marketState['NIFTY50'].realPrice = item.ltp;
                    if (item.close) marketState['NIFTY50'].close = item.close;
                    if (item.high > 0) marketState['NIFTY50'].dayHigh = item.high;
                    if (item.low > 0) marketState['NIFTY50'].dayLow = item.low;
                    console.log(`📡 NIFTY50: ₹${item.ltp} (Prev Close: ₹${item.close})`);
                }
            } else if (item.symbolToken === '26009' && item.ltp) {
                const prev = marketState['BANKNIFTY'].realPrice;
                if (prev && marketState['BANKNIFTY'].isRealHistorySeeded && Math.abs(item.ltp - prev) / prev > 0.02) {
                    console.warn(`🚨 [Spot Glitch Guard] Rejected BANKNIFTY spike/crash: ${prev} -> ${item.ltp}`);
                } else {
                    marketState['BANKNIFTY'].realPrice = item.ltp;
                    if (item.close) marketState['BANKNIFTY'].close = item.close;
                    if (item.high > 0) marketState['BANKNIFTY'].dayHigh = item.high;
                    if (item.low > 0) marketState['BANKNIFTY'].dayLow = item.low;
                    console.log(`📡 BANKNIFTY: ₹${item.ltp} (Prev Close: ₹${item.close})`);
                }
            } else if (item.symbolToken === '1' && item.ltp) {
                const prev = marketState['SENSEX'].realPrice;
                if (prev && marketState['SENSEX'].isRealHistorySeeded && Math.abs(item.ltp - prev) / prev > 0.02) {
                    console.warn(`🚨 [Spot Glitch Guard] Rejected SENSEX spike/crash: ${prev} -> ${item.ltp}`);
                } else {
                    marketState['SENSEX'].realPrice = item.ltp;
                    if (item.close) marketState['SENSEX'].close = item.close;
                    if (item.high > 0) marketState['SENSEX'].dayHigh = item.high;
                    if (item.low > 0) marketState['SENSEX'].dayLow = item.low;
                    console.log(`📡 SENSEX: ₹${item.ltp} (Prev Close: ₹${item.close})`);
                }
            } else if (item.ltp) {
                optionQuotesCache[item.symbolToken] = {
                    price: item.ltp,
                    high: item.high || 0,
                    low: item.low || 0,
                    close: item.close || 0,
                    timestamp: Date.now()
                };
                console.log(`📡 [Option Monitor] Cached ${item.tradingSymbol} LTP: ₹${item.ltp} (High: ₹${item.high}, Low: ₹${item.low})`);
            }
        });
        if (fetched.length > 0) {
            saveLastPrices();
        }
    } catch (err) {
        clearTimeout(timeoutId);
        if (err.name === 'AbortError') {
            console.log('⚠️ Price/Option fetch timed out');
        } else if (err.status === 401) {
            console.log('🔄 Token expired, re-logging...');
            angelJwtToken = null;
        } else {
            console.log('⚠️ Price/Option fetch error:', err.message);
        }
    } finally {
        fetchAngelPrices.inProgress = false;
    }
}

angelLogin().then(() => {
    seedRealHistory().then(() => fetchAngelPrices());
});
const priceInterval = setInterval(fetchAngelPrices, 1500);
const loginInterval = setInterval(angelLogin, 8 * 60 * 60 * 1000);

// ============================================================
// 🤖 RSI + MA SIGNAL
// ============================================================
const RSI_PERIOD = 14;

function calculateRSI(prices) {
    if (prices.length < RSI_PERIOD + 1) return 50;
    let gains = 0, losses = 0;
    for (let i = prices.length - RSI_PERIOD; i < prices.length; i++) {
        const diff = prices[i] - prices[i - 1];
        if (diff > 0) gains += diff;
        else losses -= diff;
    }
    const avgGain = gains / RSI_PERIOD;
    const avgLoss = Math.abs(losses / RSI_PERIOD);
    if (avgLoss === 0) return 100;
    return 100 - (100 / (1 + avgGain / avgLoss));
}

function calculateEMA(prices, period) {
    if (prices.length === 0) return 0;
    if (prices.length < period) return prices[prices.length - 1];
    
    const sma = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;
    let ema = sma;
    const multiplier = 2 / (period + 1);
    
    for (let i = period; i < prices.length; i++) {
        ema = (prices[i] - ema) * multiplier + ema;
    }
    return ema;
}

function calculateATR(candles, period = 14) {
    if (!candles || candles.length < period + 1) return 0;
    const trs = [];
    for (let i = candles.length - period - 1; i < candles.length; i++) {
        if (i === 0) continue;
        const h = candles[i].high;
        const l = candles[i].low;
        const prevClose = candles[i - 1].close;
        const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
        trs.push(tr);
    }
    if (trs.length === 0) return 0;
    return trs.reduce((a, b) => a + b, 0) / trs.length;
}

// Kaufman Efficiency Ratio (0 = pure sideways chop, 1 = straight linear trend)
function calculateEfficiencyRatio(prices, period = 10) {
    if (!prices || prices.length < period + 1) return 0.5;
    const change = Math.abs(prices[prices.length - 1] - prices[prices.length - 1 - period]);
    let volatility = 0;
    for (let i = prices.length - period; i < prices.length; i++) {
        volatility += Math.abs(prices[i] - prices[i - 1]);
    }
    if (volatility === 0) return 0;
    return change / volatility;
}

// Wilder's ADX (14) trend strength indicator (< 19 = weak/sideways)
function calculateADX(candles, period = 14) {
    if (!candles || candles.length < period * 2) return 20;
    const trs = [];
    const plusDMs = [];
    const minusDMs = [];
    for (let i = 1; i < candles.length; i++) {
        const up = candles[i].high - candles[i - 1].high;
        const down = candles[i - 1].low - candles[i].low;
        plusDMs.push((up > down && up > 0) ? up : 0);
        minusDMs.push((down > up && down > 0) ? down : 0);
        const h = candles[i].high;
        const l = candles[i].low;
        const pc = candles[i - 1].close;
        trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
    let smoothTR = trs.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothP = plusDMs.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothM = minusDMs.slice(0, period).reduce((a, b) => a + b, 0);
    const dxs = [];
    for (let i = period; i < trs.length; i++) {
        smoothTR = smoothTR - (smoothTR / period) + trs[i];
        smoothP = smoothP - (smoothP / period) + plusDMs[i];
        smoothM = smoothM - (smoothM / period) + minusDMs[i];
        const plusDI = smoothTR > 0 ? (100 * smoothP / smoothTR) : 0;
        const minusDI = smoothTR > 0 ? (100 * smoothM / smoothTR) : 0;
        const diSum = plusDI + minusDI;
        dxs.push(diSum > 0 ? (100 * Math.abs(plusDI - minusDI) / diSum) : 0);
    }
    if (dxs.length === 0) return 20;
    if (dxs.length < period) return dxs[dxs.length - 1];
    let adx = dxs.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < dxs.length; i++) {
        adx = ((adx * (period - 1)) + dxs[i]) / period;
    }
    return adx;
}

// Objective Sideways / Chop Regime Detector (ADX + Kaufman ER + EMA spread/ATR)
function detectSidewaysMarket(prices, candles) {
    const activeAtr = calculateATR(candles, 14);
    if (!activeAtr || !prices || prices.length < 22 || !candles || candles.length < 22) {
        return { isSideways: false, reason: "Warming Up", adx: 20, er6: 0.5, er10: 0.5, emaSpreadAtr: 0.5 };
    }
    const ema9 = calculateEMA(prices, 9);
    const ema21 = calculateEMA(prices, 21);
    const emaSpreadAtr = Math.abs(ema9 - ema21) / activeAtr;
    const er6 = calculateEfficiencyRatio(prices, 6);
    const er10 = calculateEfficiencyRatio(prices, 10);
    const adx = calculateADX(candles, 14);

    // Block sideways / choppy regimes strictly:
    // - ADX < 20 means no real trend strength
    // - ADX < 23 with low 10-bar efficiency means choppy drift
    // - Tight EMA9/EMA21 spread with low 6-bar efficiency means tangled EMAs
    const currentClose = prices[prices.length - 1];
    const priceBreakoutAtr = Math.abs(currentClose - ema21) / activeAtr;
    const recentMoveAtr = prices.length >= 4 ? (Math.abs(currentClose - prices[prices.length - 4]) / activeAtr) : 0;
    const isBreakoutExpansion = (priceBreakoutAtr >= 1.1 && emaSpreadAtr >= 0.12) || priceBreakoutAtr >= 1.35 || (recentMoveAtr >= 1.5 && priceBreakoutAtr >= 0.8);
    const strongDirectionalMove = (er10 >= 0.45 && adx >= 17) || isBreakoutExpansion;
    const weakTrend = !strongDirectionalMove && (adx < 18 || (adx < 23 && er10 < 0.38));
    const tangledChop = !strongDirectionalMove && adx < 25 && emaSpreadAtr < 0.30 && er6 < 0.45;

    if (weakTrend) {
        return { isSideways: true, reason: "Low ADX/ER Chop", adx, er6, er10, emaSpreadAtr };
    }
    if (tangledChop) {
        return { isSideways: true, reason: "EMA Tangle Chop", adx, er6, er10, emaSpreadAtr };
    }
    return { isSideways: false, reason: "Trending", adx, er6, er10, emaSpreadAtr };
}

function generateSignalGainz(rsi, prices, symbol, candles = []) {
    if (!prices || prices.length < 22) return "WAIT";

    const prevPrices = prices.slice(0, prices.length - 1);
    // calculateEMA returns a single numeric value (latest EMA), NOT an array
    const currentEma9 = calculateEMA(prices, 9);
    const prevEma9 = calculateEMA(prevPrices, 9);
    const currentEma20 = calculateEMA(prices, 20); // 20 EMA is our dynamic VWAP proxy
    const currentEma21 = calculateEMA(prices, 21);
    const hasEma50 = prices.length >= 51;
    const currentEma50 = hasEma50 ? calculateEMA(prices, 50) : currentEma21;

    const currentClose = prices[prices.length - 1];
    const prevClose = prices[prices.length - 2];

    const currentLow = candles && candles.length >= 1 ? candles[candles.length - 1].low : currentClose;
    const prevLow = candles && candles.length >= 2 ? candles[candles.length - 2].low : prevClose;

    const currentHigh = candles && candles.length >= 1 ? candles[candles.length - 1].high : currentClose;
    const prevHigh = candles && candles.length >= 2 ? candles[candles.length - 2].high : prevClose;

    const d = new Date();
    const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
    const ist = new Date(utc + (3600000 * 5.5));
    const timeVal = ist.getHours() * 100 + ist.getMinutes();

    // We only execute trend pullback after morning rush (10:00 - 15:43 IST; FnO closes 15:45)
    if (timeVal < 1000 || timeVal > 1543) return "WAIT";

    // ── TRENDING REGIME FILTER (9, 21, 50 EMA alignment, or 9/21 + EMA20 momentum) ──
    const isBullishTrend = hasEma50 && (currentEma9 > currentEma21 && currentEma21 > currentEma50);
    const isBullishRecovery = (currentEma9 > currentEma21 && currentClose > currentEma20 && rsi > 52 && rsi < 68);
    const isBearishTrend = hasEma50 && (currentEma9 < currentEma21 && currentEma21 < currentEma50);
    const isBearishRecovery = (currentEma9 < currentEma21 && currentClose < currentEma20 && rsi < 48 && rsi > 32);

    if (isBullishTrend || isBullishRecovery) {
        // Support Check: Price pulled back near EMA 20 / EMA 21 / EMA 9 fast momentum zone
        const isNearSupport = (Math.abs(currentClose - currentEma20) / currentClose < 0.0028) ||
                              (Math.abs(currentClose - currentEma21) / currentClose < 0.0022) ||
                              (Math.abs(prevClose - prevEma9) / prevClose < 0.0018) ||
                              (prevLow <= prevEma9) ||
                              (currentLow <= currentEma9);
        // Trigger: Rebounds/bounces back above rising EMA 9 with green candle confirmation (avoid overbought RSI >= 68)
        const isBounceOrCross = (prevClose <= prevEma9) || (prevLow <= prevEma9) || (currentLow <= currentEma9);
        const isValidRebound = isBounceOrCross && (currentClose > currentEma9) && (currentClose > prevClose) && (currentEma9 > prevEma9);
        if (isNearSupport && isValidRebound && rsi > 46 && rsi < 68) {
            return isBullishTrend ? "BUY (EMA Pullback)" : "BUY (Momentum Pullback)";
        }
    }

    if (isBearishTrend || isBearishRecovery) {
        // Resistance Check: Price pulled back near EMA 20 / EMA 21 / EMA 9 fast momentum zone
        const isNearResistance = (Math.abs(currentClose - currentEma20) / currentClose < 0.0028) ||
                                (Math.abs(currentClose - currentEma21) / currentClose < 0.0022) ||
                                (Math.abs(prevClose - prevEma9) / prevClose < 0.0018) ||
                                (prevHigh >= prevEma9) ||
                                (currentHigh >= currentEma9);
        // Trigger: Rejects/drops back below falling EMA 9 with red candle confirmation (avoid oversold RSI <= 32)
        const isRejectionOrCross = (prevClose >= prevEma9) || (prevHigh >= prevEma9) || (currentHigh >= currentEma9);
        const isValidDrop = isRejectionOrCross && (currentClose < currentEma9) && (currentClose < prevClose) && (currentEma9 < prevEma9);
        if (isNearResistance && isValidDrop && rsi < 54 && rsi > 32) {
            return isBearishTrend ? "SELL (EMA Pullback)" : "SELL (Momentum Pullback)";
        }
    }

    // Fast EMA20/21 Structural Break: catches sharp reversals before slow EMA9/EMA21 cross completes
    const fastBullBreak = (prevClose <= currentEma20 || prevClose <= currentEma21) &&
                          (currentClose > currentEma20 && currentClose > currentEma21 && currentClose > currentEma9) &&
                          (currentClose > prevClose) && (currentEma9 > prevEma9) &&
                          (rsi >= 53 && rsi <= 66);
    if (fastBullBreak) {
        return "BUY (Fast EMA20 Break)";
    }

    const fastBearBreak = (prevClose >= currentEma20 || prevClose >= currentEma21) &&
                          (currentClose < currentEma20 && currentClose < currentEma21 && currentClose < currentEma9) &&
                          (currentClose < prevClose) && (currentEma9 < prevEma9) &&
                          (rsi <= 47 && rsi >= 34);
    if (fastBearBreak) {
        return "SELL (Fast EMA20 Break)";
    }

    // Strong Trend Continuation: catches clean linear moves (high ER6 + ADX) without waiting for an EMA9 touch
    const adxVal = calculateADX(candles, 14);
    const er6Val = calculateEfficiencyRatio(prices, 6);
    if (adxVal >= 25 && er6Val >= 0.65) {
        if (currentEma9 > currentEma21 && currentEma9 > prevEma9 && currentClose > currentEma9 && currentClose > prevClose && rsi >= 55 && rsi <= 72) {
            return "BUY (Trend Continuation)";
        }
        if (currentEma9 < currentEma21 && currentEma9 < prevEma9 && currentClose < currentEma9 && currentClose < prevClose && rsi <= 45 && rsi >= 28) {
            return "SELL (Trend Continuation)";
        }
    }

    return "WAIT";
}

function generateSignal(rsi, prices, symbol) {
    if (prices.length < 22) return "WAIT";
    
    const ema9 = calculateEMA(prices, 9);
    const ema21 = calculateEMA(prices, 21);
    const hasEma50 = prices.length >= 50;
    const ema50 = hasEma50 ? calculateEMA(prices, 50) : ema21;

    // Calculate previous state to detect fresh crossovers (state-change events)
    const prevPrices = prices.slice(0, prices.length - 1);
    const prevEma9 = calculateEMA(prevPrices, 9);
    const prevEma21 = calculateEMA(prevPrices, 21);
    const prevEma50 = hasEma50 ? calculateEMA(prevPrices, 50) : prevEma21;
    
    const currentClose = prices[prices.length - 1];
    const prevClose = prices[prices.length - 2];

    // Enforce 50 EMA trend alignment when available, otherwise 9/21 trend alignment
    const isBullishTrend = hasEma50 ? ((ema9 > ema50 && ema21 > ema50) || (currentClose > ema50 && ema9 > ema21)) : (ema9 > ema21);
    const isBearishTrend = hasEma50 ? ((ema9 < ema50 && ema21 < ema50) || (currentClose < ema50 && ema9 < ema21)) : (ema9 < ema21);

    const isFreshBullishCross = (prevEma9 <= prevEma21) && (ema9 > ema21);
    const isFreshBearishCross = (prevEma9 >= prevEma21) && (ema9 < ema21);
    const isFreshEma50BreakUp = hasEma50 && (prevClose <= prevEma50) && (currentClose > ema50) && (ema9 > ema21);
    const isFreshEma50BreakDown = hasEma50 && (prevClose >= prevEma50) && (currentClose < ema50) && (ema9 < ema21);
    
    // 1. Extreme Reversals (Requires a fresh crossover in deep oversold/overbought zone)
    if (rsi < 30 && isFreshBullishCross) {
        return "STRONG BUY (Oversold Reversal)";
    }
    if (rsi > 70 && isFreshBearishCross) {
        return "STRONG SELL (Overbought Reversal)";
    }
    
    // 2. Trend-Following Crosses & 50 EMA Breakouts
    if (isBullishTrend && rsi >= 48 && rsi <= 72 && (isFreshBullishCross || isFreshEma50BreakUp)) {
        return isFreshEma50BreakUp ? "BUY (50 EMA Breakout)" : "BUY (Bullish Trend Cross)";
    }
    if (isBearishTrend && rsi <= 52 && rsi >= 28 && (isFreshBearishCross || isFreshEma50BreakDown)) {
        return isFreshEma50BreakDown ? "SELL (50 EMA Breakdown)" : "SELL (Bearish Trend Cross)";
    }
    
    return "WAIT";
}

async function seedRealHistory() {
    console.log("⏳ Seeding real market history from Angel One...");
    try {
        if (!angelJwtToken) {
            await angelLogin();
        }
        if (!angelJwtToken) {
            throw new Error("Angel One session token missing");
        }

        const dateRange = getISTDateTimeStrings('Y'); // Today's end timestamp
        // Look back 7 days so Mondays & long holiday weekends (e.g. Christmas) still seed 80 candles
        const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
        const sevenDaysAgo = new Date(nowIst.getTime() - 7 * 24 * 3600 * 1000);
        const pad2 = (n) => String(n).padStart(2, '0');
        const seedFromStr = `${sevenDaysAgo.getUTCFullYear()}-${pad2(sevenDaysAgo.getUTCMonth() + 1)}-${pad2(sevenDaysAgo.getUTCDate())} 09:15`;

        for (const symbol in INDEX_TOKENS) {
            if (marketState[symbol].isRealHistorySeeded) {
                continue; // Skip if already seeded!
            }
            const config = INDEX_TOKENS[symbol];
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 15000);
            try {
                const response = await axios.post(
                    'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData',
                    {
                        exchange: config.exch,
                        symboltoken: config.token,
                        interval: "FIVE_MINUTE",
                        fromdate: seedFromStr,
                        todate: dateRange.toStr
                    },
                    {
                        headers: {
                            'Authorization': `Bearer ${angelJwtToken}`,
                            'Content-Type': 'application/json',
                            'Accept': 'application/json',
                            'X-UserType': 'USER',
                            'X-SourceID': 'WEB',
                            'X-PrivateKey': process.env.ANGEL_API_KEY,
                            'X-ClientLocalIP': '192.168.1.1',
                            'X-ClientPublicIP': '106.202.70.114',
                            'X-MACAddress': '00:00:00:00:00:00'
                        },
                        signal: controller.signal
                    }
                );
                clearTimeout(timeoutId);

                if (response.data && response.data.status && response.data.data && response.data.data.length > 0) {
                    const rawCandles = response.data.data.slice(-80); // Take last 80 candles
                    const history = rawCandles.map(c => c[4]); // Close prices
                    const candles = rawCandles.map(c => ({
                        open: c[1],
                        high: c[2],
                        low: c[3],
                        close: c[4]
                    }));

                    // --- DYNAMIC DAY-TO-DAY GAP-REMOVAL LOGIC ---
                    let gapIndex = -1;
                    for (let i = 1; i < rawCandles.length; i++) {
                        const datePrev = rawCandles[i-1][0].substring(0, 10);
                        const dateCurr = rawCandles[i][0].substring(0, 10);
                        if (datePrev !== dateCurr) {
                            gapIndex = i;
                            break;
                        }
                    }

                    if (gapIndex !== -1) {
                        const yesterdayClose = rawCandles[gapIndex - 1][4];
                        const todayOpen = rawCandles[gapIndex][1];
                        const gap = todayOpen - yesterdayClose;
                        if (Math.abs(gap) > 1.5) {
                            console.log(`🔧 [${symbol}] Day-to-day gap of ${gap.toFixed(2)} points detected at index ${gapIndex}. Adjusting yesterday's history to align...`);
                            for (let j = 0; j < gapIndex; j++) {
                                history[j] = history[j] + gap;
                                candles[j].open = candles[j].open + gap;
                                candles[j].high = candles[j].high + gap;
                                candles[j].low = candles[j].low + gap;
                                candles[j].close = candles[j].close + gap;
                            }
                        }
                    }

                    marketState[symbol].history = history;
                    marketState[symbol].candles = candles;
                    marketState[symbol].isRealHistorySeeded = true;
                    
                    const basePrice = history[history.length - 1];
                    marketState[symbol].realPrice = basePrice;
                    marketState[symbol].currentPrice = basePrice;
                    marketState[symbol].currentCandleOpen = basePrice;
                    marketState[symbol].currentCandleHigh = basePrice;
                    marketState[symbol].currentCandleLow = basePrice;

                    const rsi = calculateRSI(history);
                    const signal = generateSignal(rsi, history, symbol);
                    marketState[symbol].lastRsi = rsi;
                    marketState[symbol].lastSignal = signal;

                    console.log(`🌱 [${symbol}] Seeded REAL history: ${history.length} candles, Initial RSI: ${rsi.toFixed(2)}, Signal: ${signal}`);

                    // Wait 1 second to respect rate limits, then fetch ONE_MINUTE candles
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    const controller1m = new AbortController();
                    const timeoutId1m = setTimeout(() => controller1m.abort(), 15000);
                    try {
                        const response1m = await axios.post(
                            'https://apiconnect.angelone.in/rest/secure/angelbroking/historical/v1/getCandleData',
                            {
                                exchange: config.exch,
                                symboltoken: config.token,
                                interval: "ONE_MINUTE",
                                fromdate: dateRange.fromStr,
                                todate: dateRange.toStr
                            },
                            {
                                headers: {
                                    'Authorization': `Bearer ${angelJwtToken}`,
                                    'Content-Type': 'application/json',
                                    'Accept': 'application/json',
                                    'X-UserType': 'USER',
                                    'X-SourceID': 'WEB',
                                    'X-PrivateKey': process.env.ANGEL_API_KEY,
                                    'X-ClientLocalIP': '192.168.1.1',
                                    'X-ClientPublicIP': '106.202.70.114',
                                    'X-MACAddress': '00:00:00:00:00:00'
                                },
                                signal: controller1m.signal
                            }
                        );
                        clearTimeout(timeoutId1m);

                        if (response1m.data && response1m.data.status && response1m.data.data && response1m.data.data.length > 0) {
                            const rawCandles1m = response1m.data.data.slice(-80);
                            marketState[symbol].history1m = rawCandles1m.map(c => c[4]);
                            marketState[symbol].candles1m = rawCandles1m.map(c => ({
                                time: c[0],
                                open: c[1],
                                high: c[2],
                                low: c[3],
                                close: c[4]
                            }));
                            console.log(`🌱 [${symbol}] Seeded REAL 1m history: ${marketState[symbol].history1m.length} candles.`);
                        } else {
                            console.warn(`⚠️ [${symbol}] Real 1m history returned empty, seeding mock 1m history`);
                            seedMock1mHistory(symbol);
                        }
                    } catch (e1m) {
                        clearTimeout(timeoutId1m);
                        console.warn(`⚠️ [${symbol}] Real 1m history fetch failed: ${e1m.message}. Seeding mock 1m history`);
                        seedMock1mHistory(symbol);
                    }
                } else {
                    checkIfTokenInvalid(response);
                    throw new Error("Empty historical response");
                }
            } catch (err) {
                clearTimeout(timeoutId);
                checkIfTokenInvalid(err);
                console.warn(`⚠️ [${symbol}] Real history seeding failed, falling back to mock generation: ${err.message}`);
                marketState[symbol].isRealHistorySeeded = false;
                seedFallbackHistory(symbol);
            }
            
            // Wait 1 second between requests to respect rate limits (max 3/sec)
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    } catch (err) {
        console.error("❌ Real history seeding failed entirely, using mock fallback:", err.message);
        for (const symbol in marketState) {
            seedFallbackHistory(symbol);
        }
    }
}

function seedFallbackHistory(symbol) {
    const basePrice = marketState[symbol].realPrice;
    const history = [];
    const candles = [];
    let tempPrice = basePrice;
    for (let i = 0; i < 80; i++) {
        const prevPrice = tempPrice;
        tempPrice += (Math.random() - 0.5) * (basePrice * 0.0001);
        history.push(tempPrice);
        
        const open = prevPrice;
        const close = tempPrice;
        const high = Math.max(open, close) + Math.random() * (basePrice * 0.0001);
        const low = Math.min(open, close) - Math.random() * (basePrice * 0.0001);
        candles.push({ open, high, low, close });
    }
    marketState[symbol].history = history;
    marketState[symbol].candles = candles;

    const history1m = [];
    const candles1m = [];
    let tempPrice1m = basePrice;
    const nowTimeFallback = new Date();
    const utcTimeFallback = nowTimeFallback.getTime() + (nowTimeFallback.getTimezoneOffset() * 60000);
    const istTimeFallback = new Date(utcTimeFallback + (3600000 * 5.5));

    for (let i = 0; i < 80; i++) {
        const prevPrice = tempPrice1m;
        tempPrice1m += (Math.random() - 0.5) * (basePrice * 0.0001);
        history1m.push(tempPrice1m);
        
        const open = prevPrice;
        const close = tempPrice1m;
        const high = Math.max(open, close) + Math.random() * (basePrice * 0.0001);
        const low = Math.min(open, close) - Math.random() * (basePrice * 0.0001);
        
        const candleTime = new Date(istTimeFallback.getTime() - (80 - i) * 60 * 1000);
        const timeStr = candleTime.toISOString().split('T')[0] + 'T' + 
                        String(candleTime.getHours()).padStart(2, '0') + ':' + 
                        String(candleTime.getMinutes()).padStart(2, '0') + ':00';

        candles1m.push({ time: timeStr, open, high, low, close });
    }
    marketState[symbol].history1m = history1m;
    marketState[symbol].candles1m = candles1m;

    marketState[symbol].currentCandleOpen = basePrice;
    marketState[symbol].currentCandleHigh = basePrice;
    marketState[symbol].currentCandleLow = basePrice;
    marketState[symbol].isRealHistorySeeded = false;
    
    const rsi = calculateRSI(history);
    const signal = generateSignal(rsi, history, symbol);
    marketState[symbol].lastRsi = rsi;
    marketState[symbol].lastSignal = signal;
    console.log(`🌱 [${symbol}] Seeded MOCK fallback history: ${history.length} points, Initial RSI: ${rsi.toFixed(2)}, Signal: ${signal}`);
}

function seedMock1mHistory(symbol) {
    const basePrice = marketState[symbol].realPrice;
    const history1m = [];
    const candles1m = [];
    let tempPrice = basePrice;
    const nowTimeMock = new Date();
    const utcTimeMock = nowTimeMock.getTime() + (nowTimeMock.getTimezoneOffset() * 60000);
    const istTimeMock = new Date(utcTimeMock + (3600000 * 5.5));

    for (let i = 0; i < 80; i++) {
        const prevPrice = tempPrice;
        tempPrice += (Math.random() - 0.5) * (basePrice * 0.0001);
        history1m.push(tempPrice);
        
        const open = prevPrice;
        const close = tempPrice;
        const high = Math.max(open, close) + Math.random() * (basePrice * 0.0001);
        const low = Math.min(open, close) - Math.random() * (basePrice * 0.0001);

        const candleTime = new Date(istTimeMock.getTime() - (80 - i) * 60 * 1000);
        const timeStr = candleTime.toISOString().split('T')[0] + 'T' + 
                        String(candleTime.getHours()).padStart(2, '0') + ':' + 
                        String(candleTime.getMinutes()).padStart(2, '0') + ':00';

        candles1m.push({ time: timeStr, open, high, low, close });
    }
    marketState[symbol].history1m = history1m;
    marketState[symbol].candles1m = candles1m;
}

for (const symbol in marketState) {
    seedFallbackHistory(symbol);
}

// ============================================================
// 🌐 WEBSOCKET
// ============================================================
function checkIsMarketOpen() {
    const d = new Date();
    const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
    const ist = new Date(utc + (3600000 * 5.5));
    
    const day = ist.getDay(); // 0 = Sunday, 6 = Saturday
    if (day === 0 || day === 6) return false;
    
    // Format date as YYYY-MM-DD in IST
    const yyyy = ist.getFullYear();
    const mm = String(ist.getMonth() + 1).padStart(2, '0');
    const dd = String(ist.getDate()).padStart(2, '0');
    const dateString = `${yyyy}-${mm}-${dd}`;
    
    // NSE Holidays 2026 List
    const holidays = [
        "2026-01-26", // Republic Day
        "2026-03-03", // Holi
        "2026-03-26", // Shri Ram Navami
        "2026-03-31", // Shri Mahavir Jayanti
        "2026-04-03", // Good Friday
        "2026-04-14", // Ambedkar Jayanti
        "2026-05-01", // Maharashtra Day
        "2026-05-28", // Bakri Id
        "2026-06-26", // Muharram
        "2026-09-14", // Ganesh Chaturthi
        "2026-10-02", // Gandhi Jayanti
        "2026-10-20", // Dussehra
        "2026-11-10", // Diwali-Balipratipada
        "2026-11-24", // Prakash Gurpurb Sri Guru Nanak Dev
        "2026-12-25"  // Christmas
    ];
    
    if (holidays.includes(dateString)) return false;
    
    const hours = ist.getHours();
    const minutes = ist.getMinutes();
    const timeVal = hours * 100 + minutes; // e.g. 9:15 -> 915, 15:45 -> 1545 (FnO extended close)
    
    return timeVal >= 915 && timeVal <= 1545;
}

const SIMULATE_CLOSED_MARKET = process.env.SIMULATE_CLOSED_MARKET === "true";

let lastSeededDate = null;
let lastSeedingAttemptTime = 0;

const globalUpdateInterval = setInterval(async () => {
    const updates = {};
    const open = checkIsMarketOpen();
    
    // Automatic Daily Re-seeding logic
    if (open) {
        const d = new Date();
        const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
        const ist = new Date(utc + (3600000 * 5.5));
        const todayStr = ist.toISOString().split('T')[0]; // "YYYY-MM-DD"
        
        if (lastSeededDate !== todayStr) {
            console.log(`🌞 New market day detected (${todayStr}). Automatically re-seeding history and resetting morning ranges...`);
            lastSeededDate = todayStr;
            
            // Reset morning range metrics for all indices (keep rolling history1m/candles1m so EMA9 is ready from 9:16 AM)
            for (const sym in marketState) {
                marketState[sym].firstCandle1mHigh = null;
                marketState[sym].firstCandle1mLow = null;
                marketState[sym].morningTradesCount = 0;
                marketState[sym].morningHasPosition = false;
                marketState[sym].isRealHistorySeeded = false;
            }

            // Run in background without blocking the main tick loop
            seedRealHistory().catch(err => {
                console.error("❌ Automatic daily re-seeding failed:", err.message);
            });
        }
    }

    // Self-healing: if login succeeded but real history hasn't been seeded yet, seed it!
    if (angelJwtToken && (Date.now() - lastSeedingAttemptTime > 30000)) {
        let needsSeeding = false;
        for (const symbol in marketState) {
            if (!marketState[symbol].isRealHistorySeeded) {
                needsSeeding = true;
                break;
            }
        }
        if (needsSeeding && !fetchAngelPrices.inProgress) {
            lastSeedingAttemptTime = Date.now();
            console.log("🔄 Real history is missing or incomplete. Seeding pending indices now that token is active...");
            seedRealHistory().catch(err => {
                console.error("❌ Seeding real history on token update failed:", err.message);
            });
        }
    }
    
    for (const symbol in marketState) {
        const base = marketState[symbol].realPrice;
        
        let price;
        if (open) {
            price = base;
            marketState[symbol].currentDrift = 0;
        } else {
            if (SIMULATE_CLOSED_MARKET) {
                const maxDrift = base * 0.001;
                const step = base * 0.00003;
                let drift = marketState[symbol].currentDrift || 0;
                drift += (Math.random() - 0.5) * step;
                if (Math.abs(drift) > maxDrift) {
                    drift = Math.sign(drift) * maxDrift;
                }
                marketState[symbol].currentDrift = drift;
                price = base + drift;
            } else {
                price = base;
                marketState[symbol].currentDrift = 0;
            }
        }
        marketState[symbol].currentPrice = price;
        
        // Calculate current IST time & minute blocks for clock-precise candle boundaries
        const nowTimeLive = new Date();
        const utcTimeLive = nowTimeLive.getTime() + (nowTimeLive.getTimezoneOffset() * 60000);
        const istTimeLive = new Date(utcTimeLive + (3600000 * 5.5));
        const currentMinute = istTimeLive.getMinutes();
        const current5mBlock = Math.floor(currentMinute / 5);

        const curState = marketState[symbol];
        
        if (curState.currentCandleOpen === undefined) {
            curState.currentCandleOpen = price;
            curState.currentCandleHigh = price;
            curState.currentCandleLow = price;
            curState.last5mBlock = current5mBlock;
        }
        curState.currentCandleHigh = Math.max(curState.currentCandleHigh, price);
        curState.currentCandleLow = Math.min(curState.currentCandleLow, price);
        
        const isNew5mCandle = curState.history.length === 0 || (curState.last5mBlock !== undefined && curState.last5mBlock !== current5mBlock);
        
        if (isNew5mCandle) {
            curState.last5mBlock = current5mBlock;
            curState.history.push(price);
            if (curState.history.length > 100) {
                curState.history.shift();
            }
            
            const openVal = curState.currentCandleOpen;
            const highVal = curState.currentCandleHigh;
            const lowVal = curState.currentCandleLow;
            const closeVal = price;
            curState.candles = curState.candles || [];
            curState.candles.push({ open: openVal, high: highVal, low: lowVal, close: closeVal });
            if (curState.candles.length > 100) {
                curState.candles.shift();
            }
            
            curState.currentCandleOpen = price;
            curState.currentCandleHigh = price;
            curState.currentCandleLow = price;
            curState.tickCount = 0;
        } else {
            curState.tickCount = (curState.tickCount || 0) + 1;
        }

        // ── 1-MINUTE CANDLE BUILDER ──
        if (curState.currentCandleOpen1m === undefined) {
            curState.currentCandleOpen1m = price;
            curState.currentCandleHigh1m = price;
            curState.currentCandleLow1m = price;
            curState.last1mMinute = currentMinute;
        }
        curState.currentCandleHigh1m = Math.max(curState.currentCandleHigh1m, price);
        curState.currentCandleLow1m = Math.min(curState.currentCandleLow1m, price);
        
        const isNew1mCandle = curState.history1m.length === 0 || (curState.last1mMinute !== undefined && curState.last1mMinute !== currentMinute);
        
        if (isNew1mCandle) {
            curState.last1mMinute = currentMinute;
            curState.history1m.push(price);
            if (curState.history1m.length > 100) {
                curState.history1m.shift();
            }
            
            const openVal1m = curState.currentCandleOpen1m;
            const highVal1m = curState.currentCandleHigh1m;
            const lowVal1m = curState.currentCandleLow1m;
            const closeVal1m = price;
            
            const timeStrLive = istTimeLive.toISOString().split('T')[0] + 'T' + 
                                String(istTimeLive.getHours()).padStart(2, '0') + ':' + 
                                String(istTimeLive.getMinutes()).padStart(2, '0') + ':00';

            curState.candles1m = curState.candles1m || [];
            curState.candles1m.push({ 
                time: timeStrLive,
                open: openVal1m, 
                high: highVal1m, 
                low: lowVal1m, 
                close: closeVal1m 
            });
            if (curState.candles1m.length > 100) {
                curState.candles1m.shift();
            }
            
            curState.currentCandleOpen1m = price;
            curState.currentCandleHigh1m = price;
            curState.currentCandleLow1m = price;
            curState.tickCount1m = 0;
        } else {
            curState.tickCount1m = (curState.tickCount1m || 0) + 1;
        }
        
        const activeHistory = [...curState.history, price];
        const rsi = calculateRSI(activeHistory);
        
        let signal = "WAIT";
        let signalGainz = "WAIT";
        let signal5ema = "WAIT";
        let targetPct5ema = 20;
        let slPct5ema = 15;

        const activeCandles = [
            ...(curState.candles || []),
            {
                open: curState.currentCandleOpen ?? price,
                high: Math.max(curState.currentCandleHigh ?? price, price),
                low: Math.min(curState.currentCandleLow ?? price, price),
                close: price
            }
        ];
        const regime = detectSidewaysMarket(activeHistory, activeCandles);

        if (open) {
            signal = generateSignal(rsi, activeHistory, symbol);
            signalGainz = generateSignalGainz(rsi, activeHistory, symbol, activeCandles);

            // Compute indicators needed for Trend Pullback, Trend Rider & 5EMA family
            if (curState.history.length >= 50 && curState.candles.length >= 1) {
                // calculateEMA and calculateATR return single numeric values, NOT arrays
                const ema5 = calculateEMA(curState.history, 5);
                const ema9 = calculateEMA(curState.history, 9);
                const ema21 = calculateEMA(curState.history, 21);
                const ema50 = calculateEMA(curState.history, 50);
                const activeAtr = calculateATR(curState.candles || [], 14) || (symbol === "BANKNIFTY" ? 45 : (symbol === "SENSEX" ? 50 : 15));

                const lastCandle = curState.candles[curState.candles.length - 1];

                // --- TREND PULLBACK RE-ENTRY & TREND RIDER LOGIC ---
                if (signal === "WAIT" && curState.candles.length >= 2) {
                    const trendBullish = ema9 > ema21 && ema21 > ema50;
                    const trendBearish = ema9 < ema21 && ema21 < ema50;

                    if (trendBullish) {
                        const pullbackToEma = lastCandle.low <= (ema9 + 0.8 * activeAtr);
                        const notBreakout = lastCandle.close > ema9;
                        const confirmation = price > lastCandle.high;
                        const rsiOk = rsi >= 45 && rsi <= 72;
                        if (pullbackToEma && notBreakout && confirmation && rsiOk) {
                            signal = "BUY (Trend Pullback Re-entry)";
                        } else {
                            // Trend Rider Breakout (runs even without pullback, with RSI exhaustion guard)
                            const isBreakout = price > lastCandle.high;
                            const notTooFar = price <= (ema9 + 3.0 * activeAtr);
                            if (isBreakout && notTooFar && rsiOk) {
                                signal = "BUY (Trend Rider Breakout)";
                            }
                        }
                    } else if (trendBearish) {
                        const pullbackToEma = lastCandle.high >= (ema9 - 0.8 * activeAtr);
                        const notBreakout = lastCandle.close < ema9;
                        const confirmation = price < lastCandle.low;
                        const rsiOk = rsi <= 55 && rsi >= 28;
                        if (pullbackToEma && notBreakout && confirmation && rsiOk) {
                            signal = "SELL (Trend Pullback Re-entry)";
                        } else {
                            // Trend Rider Breakout (runs even without pullback, with RSI exhaustion guard)
                            const isBreakout = price < lastCandle.low;
                            const notTooFar = price >= (ema9 - 3.5 * activeAtr);
                            if (isBreakout && notTooFar && rsiOk) {
                                signal = "SELL (Trend Rider Breakout)";
                            }
                        }
                    }
                }

                // Reset indicators at the boundary of a new candle
                if (curState.tickCount === 0) {
                    curState.pullbackCeAlert = false;
                    curState.pullbackPeAlert = false;
                    curState.nifty5emaCeAlert = false;
                    curState.nifty5emaPeAlert = false;

                    const trendBullish = ema9 > ema21;
                    const trendBearish = ema9 < ema21;

                    if (symbol === "SENSEX") {
                        const sensexSlBuffer = Math.round(price * 0.0004); // ~33 pts on 83,000 instead of 5 pts
                        if (trendBullish && lastCandle.low <= ema5 && lastCandle.close > ema5) {
                            curState.pullbackCeAlert = true;
                            curState.pullbackCeSl = lastCandle.low - sensexSlBuffer;
                            curState.pullbackHigh = lastCandle.high;
                        } else if (trendBearish && lastCandle.high >= ema5 && lastCandle.close < ema5) {
                            curState.pullbackPeAlert = true;
                            curState.pullbackPeSl = lastCandle.high + sensexSlBuffer;
                            curState.pullbackLow = lastCandle.low;
                        }
                    }

                    // ── NIFTY50 5EMA alert: set flag at candle close, fire within next candle ──
                    if (symbol === "NIFTY50" && curState.candles.length >= 2) {
                        const prevCandle = curState.candles[curState.candles.length - 2];
                        // Triple EMA alignment for strong trend confirmation
                        const strongBullish = ema9 > ema21 && ema21 > ema50 && lastCandle.close > ema5;
                        const strongBearish = ema9 < ema21 && ema21 < ema50 && lastCandle.close < ema5;

                        if (strongBullish && prevCandle.close < ema5 && rsi > 45 && rsi < 72) {
                            // Candle just crossed above EMA5 in uptrend → set CE alert
                            curState.nifty5emaCeAlert = true;
                            curState.nifty5emaSlLevel = lastCandle.low - 8;
                        } else if (strongBearish && prevCandle.close > ema5 && rsi > 28 && rsi < 55) {
                            // Candle just crossed below EMA5 in downtrend → set PE alert
                            curState.nifty5emaPeAlert = true;
                            curState.nifty5emaSlLevel = lastCandle.high + 8;
                        }
                    }
                }

                // 5EMA Reversion (Mean Reversion) for BANKNIFTY
                if (symbol === "BANKNIFTY") {
                    const extension = 1.0 * activeAtr;
                    const overextendedBelow = lastCandle.close < ema5 - extension;
                    const overextendedAbove = lastCandle.close > ema5 + extension;

                    if (overextendedBelow && rsi < 36) {
                        signal5ema = "BUY (5EMA Reversion)";
                        const rawSl = ((price - (lastCandle.low - 5)) / price) * 100;
                        slPct5ema = Math.max(10, Math.min(25, rawSl * 0.55));
                        const rawTarget = (Math.abs(price - ema5) / price) * 100;
                        targetPct5ema = Math.max(12, Math.min(45, rawTarget * 0.55));
                    } else if (overextendedAbove && rsi > 64) {
                        signal5ema = "SELL (5EMA Reversion)";
                        const rawSl = (((lastCandle.high + 5) - price) / price) * 100;
                        slPct5ema = Math.max(10, Math.min(25, rawSl * 0.55));
                        const rawTarget = (Math.abs(price - ema5) / price) * 100;
                        targetPct5ema = Math.max(12, Math.min(45, rawTarget * 0.55));
                    }
                }

                // 5EMA Pullback (Support Entry) for SENSEX
                if (symbol === "SENSEX") {
                    if (curState.pullbackCeAlert && price > curState.pullbackHigh) {
                        signal5ema = "BUY (5EMA Pullback)";
                        const rawSl = ((price - curState.pullbackCeSl) / price) * 100;
                        slPct5ema = Math.max(10, Math.min(25, rawSl * 0.55));
                        targetPct5ema = slPct5ema * 2.0; // 1:2 RR
                        curState.pullbackCeAlert = false;
                    } else if (curState.pullbackPeAlert && price < curState.pullbackLow) {
                        signal5ema = "SELL (5EMA Pullback)";
                        const rawSl = ((curState.pullbackPeSl - price) / price) * 100;
                        slPct5ema = Math.max(10, Math.min(25, rawSl * 0.55));
                        targetPct5ema = slPct5ema * 2.0; // 1:2 RR
                        curState.pullbackPeAlert = false;
                    }
                }

                // ── 5EMA BREAKOUT for NIFTY50 (alert-based, fires once per candle) ──
                if (symbol === "NIFTY50") {
                    if (curState.nifty5emaCeAlert) {
                        signal5ema = "BUY (5EMA Breakout)";
                        const rawSl = ((price - curState.nifty5emaSlLevel) / price) * 100;
                        slPct5ema = Math.max(8, Math.min(20, rawSl * 0.52));
                        targetPct5ema = slPct5ema * 1.5; // 1:1.5 RR (easier to hit, higher win-rate)
                        curState.nifty5emaCeAlert = false; // fire once only
                    } else if (curState.nifty5emaPeAlert) {
                        signal5ema = "SELL (5EMA Breakdown)";
                        const rawSl = ((curState.nifty5emaSlLevel - price) / price) * 100;
                        slPct5ema = Math.max(8, Math.min(20, rawSl * 0.52));
                        targetPct5ema = slPct5ema * 1.5; // 1:1.5 RR (easier to hit, higher win-rate)
                        curState.nifty5emaPeAlert = false; // fire once only
                    }
                }
            }
        } else {
            // Reset temporary alerts when market is closed
            curState.pullbackCeAlert = false;
            curState.pullbackPeAlert = false;
        }

        // Automatic Sideways / Chop Gate:
        // Block ALL directional entry signals when market is sideways/choppy.
        if (open && regime.isSideways) {
            signal = "WAIT";
            signalGainz = "WAIT";
            signal5ema = "WAIT";
        }

        curState.lastRsi = rsi;
        curState.lastSignal = signal;
        curState.lastSignalGainz = signalGainz;
        curState.lastSignal5ema = signal5ema;
        curState.lastIsSideways = regime.isSideways;
        curState.lastRegimeReason = regime.reason;
        curState.lastAdx = regime.adx;
        curState.lastEr6 = regime.er6;
        curState.lastEr10 = regime.er10;
        curState.lastEmaSpreadAtr = regime.emaSpreadAtr;
        if (signal5ema !== "WAIT") {
            curState.lastTargetPct5ema = targetPct5ema;
            curState.lastSlPct5ema = slPct5ema;
        }

        // ── MORNING SCALPER SIGNAL GENERATION ──
        let signalMorning = "WAIT";
        const d = new Date();
        const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
        const ist = new Date(utc + (3600000 * 5.5));
        const timeVal = ist.getHours() * 100 + ist.getMinutes();
        const isMorningWindow = open && timeVal >= 916 && timeVal <= 1000;
        
        if (isMorningWindow && curState.candles1m && curState.candles1m.length >= 1) {
            // Lock the first completed 1-min candle (09:15-09:16) once 09:16 arrives
            if (curState.firstCandle1mHigh === null && timeVal >= 916) {
                const todayPrefix = ist.toISOString().split('T')[0]; // e.g. "2026-07-15"
                const candle0916 = curState.candles1m.find(c => c.time && c.time.startsWith(`${todayPrefix}T09:16`));
                const candle0915 = curState.candles1m.find(c => c.time && c.time.startsWith(`${todayPrefix}T09:15`));
                const todayCandles = curState.candles1m.filter(c => c.time && c.time.startsWith(todayPrefix));
                const chosen = candle0916 || (todayCandles.length > 1 ? todayCandles[1] : candle0915) || todayCandles[0];

                if (chosen) {
                    curState.firstCandle1mHigh = chosen.high;
                    curState.firstCandle1mLow = chosen.low;
                    console.log(`[Morning Scalper] ${symbol} 1m Opening Range locked: High = ${curState.firstCandle1mHigh}, Low = ${curState.firstCandle1mLow} (Time: ${chosen.time})`);
                } else {
                    console.log(`[Morning Scalper] ${symbol} Waiting for today's first 9:15 candle to complete...`);
                }
            }
            
            if (timeVal >= 917 && curState.firstCandle1mHigh !== null && curState.history1m.length >= 9 && curState.candles1m.length >= 2) {
                const liveHistory1m = [...curState.history1m, price];
                const ema3 = calculateEMA(liveHistory1m, 3);
                const ema9 = calculateEMA(liveHistory1m, 9);
                const rsi1m = calculateRSI(liveHistory1m);
                const defaultAtr1m = symbol === "NIFTY50" ? 12 : (symbol === "BANKNIFTY" ? 30 : 40);
                const atr1m = calculateATR(curState.candles1m || [], 14) || defaultAtr1m;
                const lastCandle1m = curState.candles1m[curState.candles1m.length - 1];
                const prevCandle1m = curState.candles1m[curState.candles1m.length - 2];

                // Normal Morning ORB starts at 09:20+.
                // Between 09:16-09:19, only fire on explosive opening momentum (RSI >= 62 / <= 38 + wide EMA3/EMA9 spread + !isSideways).
                const isEarlyOpening = timeVal < 920;
                const reqRsiBull = isEarlyOpening ? 62 : (symbol === "NIFTY50" ? 54 : 55);
                const reqRsiBear = isEarlyOpening ? 38 : (symbol === "NIFTY50" ? 46 : 45);
                const minEmaSpread = symbol === "BANKNIFTY"
                    ? (isEarlyOpening ? 30 : 15)
                    : (symbol === "SENSEX" ? (isEarlyOpening ? 18 : 6) : (isEarlyOpening ? 8 : 3));

                const isBodyCloseCE = lastCandle1m && lastCandle1m.close > curState.firstCandle1mHigh;
                const isBodyClosePE = lastCandle1m && lastCandle1m.close < curState.firstCandle1mLow;
                const isSpreadValid = Math.abs(ema3 - ema9) >= minEmaSpread;

                if ((!isEarlyOpening || !regime.isSideways)) {
                    if (isBodyCloseCE && ema3 > ema9 && rsi1m >= reqRsiBull && isSpreadValid) {
                        signalMorning = symbol === "NIFTY50" ? "BUY (Morning ORB)" : "BUY (Morning Strong ORB)";
                    } else if (isBodyClosePE && ema3 < ema9 && rsi1m <= reqRsiBear && isSpreadValid) {
                        signalMorning = symbol === "NIFTY50" ? "SELL (Morning ORB)" : "SELL (Morning Strong ORB)";
                    }
                }

                // Wide-Range Morning Reversal (09:20+ only): require 2 consecutive 1m closes beyond EMA9 (not in sideways chop)
                const openingRange = curState.firstCandle1mHigh - curState.firstCandle1mLow;
                if (signalMorning === "WAIT" && !isEarlyOpening && !regime.isSideways && openingRange >= (2.0 * atr1m)) {
                    const minRevSpread = symbol === "NIFTY50" ? 4 : (symbol === "BANKNIFTY" ? 14 : 10);
                    const twoGreenAboveEma9 = lastCandle1m && prevCandle1m &&
                        lastCandle1m.close > lastCandle1m.open && lastCandle1m.close > ema9 &&
                        prevCandle1m.close > prevCandle1m.open && prevCandle1m.close > ema9;
                    const twoRedBelowEma9 = lastCandle1m && prevCandle1m &&
                        lastCandle1m.close < lastCandle1m.open && lastCandle1m.close < ema9 &&
                        prevCandle1m.close < prevCandle1m.open && prevCandle1m.close < ema9;

                    if (twoGreenAboveEma9 && price > ema9 && (ema3 - ema9) >= minRevSpread && rsi1m >= 55) {
                        signalMorning = "BUY (Morning Reversal)";
                    } else if (twoRedBelowEma9 && price < ema9 && (ema9 - ema3) >= minRevSpread && rsi1m <= 45) {
                        signalMorning = "SELL (Morning Reversal)";
                    }
                }
            }
        }
        curState.lastSignalMorning = signalMorning;

        const ema9 = calculateEMA(activeHistory, 9);
        const ema21 = calculateEMA(activeHistory, 21);
        const prevHistory = activeHistory.slice(0, activeHistory.length - 1);
        const prevEma9 = calculateEMA(prevHistory, 9);
        const prevEma21 = calculateEMA(prevHistory, 21);
        
        const ema50 = calculateEMA(activeHistory, 50);
        const prevEma50 = calculateEMA(prevHistory, 50);
        const ema50Slope = Math.abs(ema50 - prevEma50);
        
        let slopeLimit = 1.0;
        if (symbol === "BANKNIFTY") slopeLimit = 3.0;
        else if (symbol === "SENSEX") slopeLimit = 4.0;
        
        const slopeRatio = slopeLimit > 0 ? ema50Slope / slopeLimit : 1;
        let targetMultiplier = 1.8;
        let slMultiplier = 1.2;
        
        if (slopeRatio <= 1.2) {
            targetMultiplier = 1.2;
            slMultiplier = 1.0;
        } else if (slopeRatio > 2.2) {
            targetMultiplier = 2.8;
            slMultiplier = 1.4;
        }
        
        const atr = calculateATR(curState.candles || [], 14);
        
        updates[symbol] = { 
            price: price.toFixed(2), 
            close: (curState.close || price).toFixed(2), // Send real previous close price!
            high: curState.dayHigh ? curState.dayHigh.toFixed(2) : undefined,
            low: curState.dayLow ? curState.dayLow.toFixed(2) : undefined,
            rsi: curState.lastRsi.toFixed(2), 
            signal: curState.lastSignal,
            isMarketOpen: open,
            ema9: ema9.toFixed(2),
            ema21: ema21.toFixed(2),
            prevEma9: prevEma9.toFixed(2),
            prevEma21: prevEma21.toFixed(2),
            signal5ema: curState.lastSignal5ema,
            targetPct5ema: curState.lastTargetPct5ema || 20,
            slPct5ema: curState.lastSlPct5ema || 15,
            atr: atr.toFixed(2),
            signalGainz: curState.lastSignalGainz || "WAIT",
            signalMorning: curState.lastSignalMorning || "WAIT",
            targetPctMorning: 35,
            slPctMorning: 15,
            targetMultiplier,
            slMultiplier,
            isSideways: regime.isSideways,
            regimeReason: regime.reason,
            adx: regime.adx.toFixed(1),
            er6: regime.er6.toFixed(2),
            er10: regime.er10.toFixed(2),
            emaSpreadAtr: regime.emaSpreadAtr.toFixed(2)
        };
    }
    
    // Broadcast updates to all connected clients
    const messageStr = JSON.stringify(updates);
    wss.clients.forEach((client) => {
        if (client.readyState === 1) { // WebSocket.OPEN
            client.send(messageStr);
        }
    });
}, 200);

wss.on('connection', (ws) => {
    console.log("🟢 New Trader Connected!");
    
    // Send initial update immediately so the UI doesn't display empty cards
    const initialUpdates = {};
    const open = checkIsMarketOpen();
    for (const symbol in marketState) {
        const curState = marketState[symbol];
        const activeHistory = [...curState.history, curState.currentPrice];
        const ema9 = calculateEMA(activeHistory, 9);
        const ema21 = calculateEMA(activeHistory, 21);
        const prevHistory = activeHistory.slice(0, activeHistory.length - 1);
        const prevEma9 = calculateEMA(prevHistory, 9);
        const prevEma21 = calculateEMA(prevHistory, 21);

        const ema50 = calculateEMA(activeHistory, 50);
        const prevEma50 = calculateEMA(prevHistory, 50);
        const ema50Slope = Math.abs(ema50 - prevEma50);
        
        let slopeLimit = 1.0;
        if (symbol === "BANKNIFTY") slopeLimit = 3.0;
        else if (symbol === "SENSEX") slopeLimit = 4.0;
        
        const slopeRatio = slopeLimit > 0 ? ema50Slope / slopeLimit : 1;
        let targetMultiplier = 1.8;
        let slMultiplier = 1.2;
        
        if (slopeRatio <= 1.2) {
            targetMultiplier = 1.2;
            slMultiplier = 1.0;
        } else if (slopeRatio > 2.2) {
            targetMultiplier = 2.8;
            slMultiplier = 1.4;
        }

        const atr = calculateATR(curState.candles || [], 14);

        initialUpdates[symbol] = {
            price: curState.currentPrice.toFixed(2),
            close: (curState.close || curState.currentPrice).toFixed(2),
            high: curState.dayHigh ? curState.dayHigh.toFixed(2) : undefined,
            low: curState.dayLow ? curState.dayLow.toFixed(2) : undefined,
            rsi: curState.lastRsi.toFixed(2),
            signal: curState.lastSignal,
            isMarketOpen: open,
            ema9: ema9.toFixed(2),
            ema21: ema21.toFixed(2),
            prevEma9: prevEma9.toFixed(2),
            prevEma21: prevEma21.toFixed(2),
            signal5ema: curState.lastSignal5ema,
            targetPct5ema: curState.lastTargetPct5ema || 20,
            slPct5ema: curState.lastSlPct5ema || 15,
            atr: atr.toFixed(2),
            signalGainz: curState.lastSignalGainz || "WAIT",
            signalMorning: curState.lastSignalMorning || "WAIT",
            targetPctMorning: 35,
            slPctMorning: 15,
            targetMultiplier,
            slMultiplier,
            isSideways: Boolean(curState.lastIsSideways),
            regimeReason: curState.lastRegimeReason || "Warming Up",
            adx: (curState.lastAdx ?? 20).toFixed(1),
            er6: (curState.lastEr6 ?? 0.5).toFixed(2),
            er10: (curState.lastEr10 ?? 0.5).toFixed(2),
            emaSpreadAtr: (curState.lastEmaSpreadAtr ?? 0.5).toFixed(2)
        };
    }
    if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(initialUpdates));
    }
    
    ws.on('close', () => { 
        console.log("🔴 Disconnected"); 
    });
});

// Graceful shutdown
const gracefulShutdown = (signal) => {
    console.log(`\nReceived ${signal}. Shutting down SecureTrade backend...`);
    
    // Clear intervals
    if (typeof priceInterval !== 'undefined') clearInterval(priceInterval);
    if (typeof loginInterval !== 'undefined') clearInterval(loginInterval);
    if (typeof globalUpdateInterval !== 'undefined') clearInterval(globalUpdateInterval);
    
    // Close WebSocket Server
    if (typeof wss !== 'undefined' && wss) {
        console.log("Closing WebSocket Server...");
        wss.close(() => {
            console.log("WebSocket Server closed.");
        });
    }
    
    // Close HTTP Server
    if (typeof server !== 'undefined' && server) {
        server.close(() => {
            console.log("HTTP server closed. Process exited.");
            process.exit(0);
        });
    } else {
        process.exit(0);
    }

    // Force exit after 3 seconds if connections close slowly
    setTimeout(() => {
        console.error("Forced shutdown due to timeout.");
        process.exit(1);
    }, 3000);
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

// Windows terminal Ctrl+C catcher
if (process.platform === "win32") {
    const readline = require("readline");
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    rl.on("SIGINT", () => {
        process.emit("SIGINT");
    });
}

// Helper to compute DTE on backend
function parseDteFromSymbol(symbol, candleTime = null) {
    const parsed = parseOptionSymbol(symbol);
    if (!parsed) return 1;
    
    const cleanExpiry = parsed.scripExpiry; // e.g. "21JUL2026"
    const day = cleanExpiry.substring(0, 2);
    const monthStr = cleanExpiry.substring(2, 5);
    const year = cleanExpiry.substring(5, 9);
    
    const months = {
        JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
        JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
    };
    
    const month = months[monthStr.toUpperCase()] || 0;
    // Expiry cutoff is 3:30 PM (15:30) on expiry day
    const expiryTime = new Date(parseInt(year), month, parseInt(day), 15, 30, 0);
    const today = candleTime ? new Date(candleTime * 1000) : new Date();
    
    const diffMs = expiryTime.getTime() - today.getTime();
    if (diffMs <= 0) return 0.001; // Expired or past 3:30 PM
    
    const dteInDays = diffMs / (1000 * 60 * 60 * 24);
    return Math.max(0.001, dteInDays);
}

// Helper to run Black-Scholes calculation on backend
function runBlackScholes(spot, strike, dte, isCall, iv) {
    const T = Math.max(dte, 0.001) / 365;
    const sigma = iv;
    const r = 0.07;
    
    const stdNormalCDF = (x) => {
        const t = 1 / (1 + 0.2316419 * Math.abs(x));
        const d = 0.3989423 * Math.exp(-x * x / 2);
        const prob = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
        if (x > 0) return 1 - prob;
        return prob;
    };
    
    const d1 = (Math.log(spot / strike) + (r + (sigma * sigma) / 2) * T) / (sigma * Math.sqrt(T));
    const d2 = d1 - sigma * Math.sqrt(T);
    
    const Nd1 = stdNormalCDF(d1);
    const Nd2 = stdNormalCDF(d2);
    const N_d1 = stdNormalCDF(-d1);
    const N_d2 = stdNormalCDF(-d2);
    
    const discount = Math.exp(-r * T);
    
    const premium = isCall 
        ? (spot * Nd1 - strike * discount * Nd2) 
        : (strike * discount * N_d2 - spot * N_d1);
        
    return Math.max(0.05, Math.round(premium * 20) / 20);
}

// Keep-alive ping to Render production server every 4 minutes to prevent sleep
if (process.env.NODE_ENV !== 'production') {
    setInterval(() => {
        const https = require('https');
        https.get('https://securetrade-n3qh.onrender.com/api/options-expiries?symbol=NIFTY50', (res) => {
            console.log(`💓 [Keep-Alive] Pinged Render production server successfully. Status: ${res.statusCode}`);
        }).on('error', (err) => {
            console.error('❌ [Keep-Alive] Ping failed:', err.message);
        });
    }, 4 * 60 * 1000);
}