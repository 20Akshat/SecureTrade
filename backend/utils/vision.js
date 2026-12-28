const axios = require('axios');

/**
 * Analyzes a document screenshot using Google Gemini Vision API.
 * Compares the image text with the expected ID value, extracts owner name, and checks authenticity.
 */
async function verifyDocumentImage(imageBuffer, mimeType, expectedId, documentType) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        console.error("❌ [VISION ERROR] GEMINI_API_KEY is not configured. Blocking verification to prevent fraud.");
        return { success: false, isAuthentic: false, matched: false, extractedName: "", reason: "Document verification service is not configured. Please contact support." };
    }

    const base64Image = imageBuffer.toString('base64');
    const prompt = `Analyze this uploaded image which is supposed to be a ${documentType}.
Expected ${documentType} Number / ID to find: "${expectedId}".

You must perform four strict checks:
1. Document Identification: Check if the uploaded image is actually a valid document of type ${documentType} (e.g., Aadhaar Card, PAN Card, or Broker/Setting Profile page). If the image is a random photograph, selfie, animal, object, landscape, text of a book, or any other unrelated file, you must reject it.
2. Strict ID Verification: Locate the ${documentType} ID/Number printed in the image. It must match the expected ID "${expectedId}" (case-insensitive, ignoring spaces or hyphens). Note: If this is an Aadhaar Card and the image is an official Masked Aadhaar (showing XXXX XXXX followed by the last 4 digits), verify that the visible last 4 digits match the last 4 digits of "${expectedId}". If the document image contains a different ID/Number, you MUST return "matched": false.
3. Full Name Extraction: Extract the cardholder's / account owner's Full Name from the document image text. The owner name must be present on the document. If no name can be read, or if the name is cropped/missing, set "matched": false and explain in the reason.
4. Authenticity Check: Look closely for digital alterations. Are there misaligned letters/digits, inconsistent fonts within the ID string, duplicate text overlays, copy-paste artifact borders, or whiteout spots indicating Photoshop/editing? Do not fail blurry or normal camera photos, only flag clear digital modifications of the document contents.

Respond in strict JSON format:
{
  "isAuthentic": true/false,
  "matched": true/false,
  "extractedName": "EXTRACTED_FULL_NAME_HERE",
  "reason": "Brief reason explaining the match, extracted name and authenticity result"
}`;

    const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
    let lastError = 'Unknown Vision API error';

    for (const model of models) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                const response = await axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
                    {
                        contents: [
                            {
                                parts: [
                                    { text: prompt },
                                    {
                                        inlineData: {
                                            mimeType: mimeType || "image/jpeg",
                                            data: base64Image
                                        }
                                    }
                                ]
                            }
                        ],
                        generationConfig: {
                            responseMimeType: "application/json"
                        }
                    },
                    {
                        headers: { "Content-Type": "application/json" },
                        timeout: 25000
                    }
                );

                const candidate = response.data?.candidates?.[0];
                const textResponse = candidate?.content?.parts?.[0]?.text;
                if (!textResponse) {
                    lastError = "Empty response from Vision AI.";
                    continue;
                }

                const parsed = JSON.parse(textResponse.trim());
                return {
                    success: true,
                    isAuthentic: parsed.isAuthentic,
                    matched: parsed.matched,
                    extractedName: parsed.extractedName || "",
                    reason: parsed.reason
                };
            } catch (err) {
                const status = err.response?.status;
                lastError = err.message;
                console.error(`Gemini Vision API Error (${model}, attempt ${attempt}, status ${status || 'N/A'}):`, err.message);
                if (status === 503 || status === 429 || (status >= 500 && status < 600) || !status) {
                    await new Promise(r => setTimeout(r, 800 * attempt));
                    continue;
                }
                break; // Non-retryable error (e.g. 400/404), try next model
            }
        }
    }

    return { success: false, error: `Vision verification temporarily busy (${lastError}). Please try again in a moment.` };
}

module.exports = { verifyDocumentImage };
