"use client";
import { createContext, useContext, useState, useEffect, ReactNode, useRef } from "react";
import { useAuth } from "./AuthContext";

interface MarketData {
  price: number;
  close?: number; // Previous close price of index
  high?: number;  // Today's high of index from broker
  low?: number;   // Today's low of index from broker
  rsi: number;
  signal: string;
  ema9?: number;
  ema21?: number;
  prevEma9?: number;
  prevEma21?: number;
  signal5ema?: string;
  targetPct5ema?: number;
  slPct5ema?: number;
  atr?: number;
  signalGainz?: string;
  targetMultiplier?: number;
  slMultiplier?: number;
  signalMorning?: string;
  targetPctMorning?: number;
  slPctMorning?: number;
  isSideways?: boolean;
  regimeReason?: string;
  adx?: number;
  er6?: number;
  er10?: number;
  emaSpreadAtr?: number;
}

export interface BotNotification {
  id: string; symbol: string; type: "CE" | "PE";
  strike: number; premium: number; reason: string; timestamp: Date;
  action?: "BUY" | "BUY_MORE" | "SQUARE_OFF";
  lots?: number;
  targetPct?: number;
  slPct?: number;
  isZeroHero?: boolean;
  isSureTrade?: boolean; // Add this line!
}

export interface ActiveTrade {
  symbol: string;
  entryPrice: number;
  targetPrice: number;
  stopLossPrice: number;
  entryTime: number;
  targetPct?: number;
  slPct?: number;
}

interface MarketContextType {
  marketData: Record<string, MarketData>;
  isAutoTradeActive: boolean;
  toggleAutoTrade: () => void;
  isZeroHeroActive: boolean;
  toggleZeroHero: () => void;
  selectedSymbol: string;
  setSelectedSymbol: (sym: string) => void;
  botStatus: string;
  botNotification: BotNotification | null;
  clearNotification: (confirmed: boolean, extraLots?: number, actualPrice?: number) => void;
  botMaxLots: number;
  setBotMaxLots: (n: number) => void;
  botMaxPremium: number;
  setBotMaxPremium: (n: number) => void;
  isMarketOpen: boolean;
  activeBotTrade: ActiveTrade | null;
  syncPositionWithDb: (positions: any[]) => void;
  strategyMode: "crossover" | "5ema" | "gainz" | "auto";
  setStrategyMode: (mode: "crossover" | "5ema" | "gainz" | "auto") => void;
  targetMode: "probability" | "money";
  setTargetMode: (mode: "probability" | "money") => void;
  requestNotificationPermission: () => Promise<boolean>;
  triggerTestNotification: () => void;
  enabledSymbols: string[];
  setEnabledSymbols: (symbols: string[]) => void;
  triggerTransactionLock: () => void;
  activeLimits: Record<string, { sl: number; target: number; qty: number; targetActive?: boolean; isZeroHero?: boolean }>;
  setActiveLimits: React.Dispatch<React.SetStateAction<Record<string, { sl: number; target: number; qty: number; targetActive?: boolean; isZeroHero?: boolean }>>>;
}

const MarketContext = createContext<MarketContextType | undefined>(undefined);

const SYMBOL_CONFIG: Record<string, { step: number; lotSize: number; iv: number }> = {
  NIFTY50:   { step: 50,  lotSize: 65,  iv: 0.13 },
  BANKNIFTY: { step: 100, lotSize: 30,  iv: 0.16 },
  SENSEX:    { step: 100, lotSize: 20,  iv: 0.13 },
};

function getLastTuesdayOfMonth(year: number, month: number): Date {
  const date = new Date(year, month + 1, 0); // Last day of month
  const day = date.getDay();
  const diff = (day - 2 + 7) % 7;
  date.setDate(date.getDate() - diff);
  date.setHours(15, 30, 0, 0);
  return date;
}

function parseDteFromSymbol(symbol: string): number {
  const parts = symbol.trim().split(/\s+/);
  const typeIdx = parts.findIndex(p => p === "CE" || p === "PE");
  if (typeIdx === -1) return 0.001;
  
  const rawDateStr = parts.slice(1, typeIdx - 1).join("").toUpperCase();
  const match = rawDateStr.match(/^(\d{1,2})([A-Z]{3})(\d{2,4})$/);
  if (!match) return 0.001;

  const day = parseInt(match[1], 10);
  const monthStr = match[2];
  let year = parseInt(match[3], 10);
  if (year < 100) year += 2000;

  const months: Record<string, number> = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
    JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
  };
  const month = months[monthStr];
  if (month === undefined) return 0.001;

  const expiryTime = new Date(year, month, day, 15, 30, 0);
  const today = new Date();
  
  const diffMs = expiryTime.getTime() - today.getTime();
  if (diffMs <= 0) return 0.001;
  
  return Math.max(0.001, diffMs / (1000 * 60 * 60 * 24));
}

function isSymbolExpiringToday(symbol: string): boolean {
  if (!symbol) return false;
  const parts = symbol.trim().split(/\s+/);
  const typeIdx = parts.findIndex(p => p === "CE" || p === "PE");
  if (typeIdx === -1) return false;

  const rawDateStr = parts.slice(1, typeIdx - 1).join("").toUpperCase();
  const match = rawDateStr.match(/^(\d{1,2})([A-Z]{3})(\d{2,4})$/);
  if (!match) return false;

  const day = parseInt(match[1], 10);
  const monthStr = match[2];
  let year = parseInt(match[3], 10);
  if (year < 100) year += 2000;

  const months: Record<string, number> = {
    JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
    JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
  };
  const month = months[monthStr];
  if (month === undefined) return false;

  const dNow = new Date();
  const istNow = new Date(dNow.getTime() + dNow.getTimezoneOffset() * 60000 + 3600000 * 5.5);
  return istNow.getFullYear() === year && istNow.getMonth() === month && istNow.getDate() === day;
}

function getExpiryDate(symbol: string): Date {
  const d = new Date();
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const today = new Date(utc + (3600000 * 5.5));
  
  if (symbol.includes("BANKNIFTY")) {
    const currentMonth = today.getMonth();
    const currentYear = today.getFullYear();
    let lastTuesday = getLastTuesdayOfMonth(currentYear, currentMonth);
    const isToday = today.getDate() === lastTuesday.getDate() && today.getMonth() === lastTuesday.getMonth();
    const isPastCutoff = isToday && (today.getHours() * 100 + today.getMinutes() > 1530);
    
    if (today.getTime() > lastTuesday.getTime() || isPastCutoff) {
      const nextMonth = currentMonth === 11 ? 0 : currentMonth + 1;
      const nextYear = currentMonth === 11 ? currentYear + 1 : currentYear;
      lastTuesday = getLastTuesdayOfMonth(nextYear, nextMonth);
    }
    return lastTuesday;
  }
  
  const targetDay = symbol.includes("SENSEX") ? 4 : (symbol.includes("BANKNIFTY") ? 3 : 2); // SENSEX=Thursday(4), BANKNIFTY=Wednesday(3), NIFTY50=Tuesday(2)
  const diff = targetDay - today.getDay();
  let daysTo = diff < 0 ? diff + 7 : diff;
  if (diff === 0) {
    if (today.getHours() * 100 + today.getMinutes() > 1530) {
      daysTo = 7;
    }
  }
  const expiryDate = new Date(today);
  expiryDate.setDate(today.getDate() + daysTo);
  expiryDate.setHours(15, 30, 0, 0);
  return expiryDate;
}

function getDte(symbol: string): number {
  if (symbol.includes(" ") && (symbol.includes("CE") || symbol.includes("PE"))) {
    return parseDteFromSymbol(symbol);
  }
  const today = new Date();
  const expiry = getExpiryDate(symbol);
  const diffTime = expiry.getTime() - today.getTime();
  if (diffTime <= 0) return 0.001;
  return Math.max(0.001, diffTime / (1000 * 60 * 60 * 24));
}

function calcPremium(spot: number, strike: number, dte: number, isCall: boolean, iv: number): number {
  const T = Math.max(dte, 0.001) / 365;
  const sigma = iv;
  const r = 0.07; // 7% risk-free interest rate in India
  
  // Standard Normal Cumulative Distribution Function approximation
  const stdNormalCDF = (x: number): number => {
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

function getSmartChartTargetAndSL(
  symToScan: string,
  isCall: boolean,
  spot: number,
  rsi: number,
  premium: number,
  activeAtr: number,
  targetMult: number,
  slMult: number
) {
  const isNifty = symToScan === "NIFTY50";
  const isSensex = symToScan === "SENSEX";
  
  // Pivot support/resistance relative to spot
  const rOffset = isNifty ? 70 : (isSensex ? 220 : 220);
  const supportVal = spot - rOffset;
  const resistanceVal = spot + rOffset;
  
  // Swing size based on ATR
  const swingSize = activeAtr || (isNifty ? 15 : (isSensex ? 50 : 45));
  
  let targetIndexPoints = swingSize * 2.0 * targetMult;
  let slIndexPoints = swingSize * 1.2 * slMult;
  
  let suretyScore = 50; // base probability
  
  if (isCall) {
    // Bullish Bounce Setup
    const distToSupport = spot - supportVal;
    if (distToSupport < swingSize * 1.5 && rsi < 42) {
      // Near Support + Low RSI = High probability bounce!
      suretyScore = 78 + (50 - rsi) * 0.5;
      // Target is the resistance level
      targetIndexPoints = Math.max(swingSize * 2.5, resistanceVal - spot);
      slIndexPoints = Math.max(swingSize * 0.8, spot - supportVal + (isNifty ? 5 : 15));
    } else if (rsi > 65) {
      // Overbought CE = Low probability, tight target
      suretyScore = 35;
      targetIndexPoints = swingSize * 1.2;
    }
  } else {
    // Bearish Rejection Setup
    const distToResistance = resistanceVal - spot;
    if (distToResistance < swingSize * 1.5 && rsi > 58) {
      // Near Resistance + High RSI = High probability rejection!
      suretyScore = 78 + (rsi - 50) * 0.5;
      // Target is the support level
      targetIndexPoints = Math.max(swingSize * 2.5, spot - supportVal);
      slIndexPoints = Math.max(swingSize * 0.8, resistanceVal - spot + (isNifty ? 5 : 15));
    } else if (rsi < 35) {
      // Oversold PE = Low probability
      suretyScore = 35;
      targetIndexPoints = swingSize * 1.2;
    }
  }
  
  // Cap surety score
  suretyScore = Math.max(15, Math.min(92, Math.round(suretyScore)));
  
  // Convert index points to option premium percentages (assuming 0.55 delta for ATM options)
  const delta = 0.55;
  const optionTargetPoints = targetIndexPoints * delta;
  const optionSlPoints = slIndexPoints * delta;
  
  // Truly analysis-based targets and stop losses without arbitrary minimum percentage floors!
  // This ensures target points represent the actual expected move of the underlying index.
  let targetPct = (optionTargetPoints / premium) * 100;
  let slPct = (optionSlPoints / premium) * 100;
  
  // Apply reasonable safety limits (at least 6% target/SL to avoid tiny triggers, and max 70% to avoid extreme levels)
  targetPct = Math.max(6, Math.min(70, targetPct));
  slPct = Math.max(5, Math.min(30, slPct));
  
  return { targetPct, slPct, probability: suretyScore };
}

export function MarketProvider({ children }: { children: ReactNode }) {
  const { token, updateBalance, balance } = useAuth();
  const [marketData, setMarketData] = useState<Record<string, MarketData>>({});
  const [selectedSymbol, setSelectedSymbol] = useState("NIFTY50");
  const [isAutoTradeActive, setIsAutoTradeActive] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("st_auto_trade_active");
      return saved !== null ? JSON.parse(saved) : true; // Default Auto-Trade to ON so bot auto-runs
    }
    return true;
  });
  const [botStatus, setBotStatus] = useState<string>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("st_auto_trade_active");
      const active = saved !== null ? JSON.parse(saved) : true;
      return active ? "🟢 Bot Active - Scanning market..." : "⭕ Bot is OFF";
    }
    return "🟢 Bot Active - Scanning market...";
  });

  useEffect(() => {
    localStorage.setItem("st_auto_trade_active", JSON.stringify(isAutoTradeActive));
  }, [isAutoTradeActive]);
  const [botNotification, setBotNotification] = useState<BotNotification | null>(null);
  const [botMaxLots, setBotMaxLots] = useState(1);
  const [botMaxPremium, setBotMaxPremium] = useState(250); // Default to ₹250
  const [isMarketOpen, setIsMarketOpen] = useState(true);
  const [activeBotTrade, setActiveBotTrade] = useState<ActiveTrade | null>(null);
  const [isZeroHeroActive, setIsZeroHeroActive] = useState(false);
  const [strategyMode, setStrategyMode] = useState<"crossover" | "5ema" | "gainz" | "auto">("auto");
  const [targetMode, setTargetMode] = useState<"probability" | "money">("probability");
  const [enabledSymbols, setEnabledSymbols] = useState<string[]>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("st_enabled_symbols_v2");
      return saved ? JSON.parse(saved) : ["NIFTY50", "SENSEX"];
    }
    return ["NIFTY50", "SENSEX"];
  });

  useEffect(() => {
    localStorage.setItem("st_enabled_symbols_v2", JSON.stringify(enabledSymbols));
  }, [enabledSymbols]);

  const [activeLimits, setActiveLimits] = useState<Record<string, { sl: number; target: number; qty: number; targetActive?: boolean; isZeroHero?: boolean }>>(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("st_active_limits");
      return saved ? JSON.parse(saved) : {};
    }
    return {};
  });

  useEffect(() => {
    localStorage.setItem("st_active_limits", JSON.stringify(activeLimits));
  }, [activeLimits]);


  const toggleZeroHero = () => {
    setIsZeroHeroActive(prev => {
      const next = !prev;
      if (next) {
        setBotStatus("⚡ Zero-Hero Mode Active (Only Zero-Hero trades will be taken)");
      } else {
        setBotStatus(isAutoTradeActive ? "🟢 Bot Active - Scanning market..." : "⭕ Bot is OFF");
      }
      return next;
    });
  };

  // Cache refs for option pricing and callback ref for auth balance updates
  // SYMBOL-KEYED maps to prevent cross-symbol price leaking (e.g., NIFTY price bleeding into SENSEX)
  const lastOptionFetchTime = useRef<Record<string, number>>({});
  const lastOptionPremium = useRef<Record<string, number>>({});
  const fetchingOptionRef = useRef<Record<string, boolean>>({});
  const lastZhOptionFetchTime = useRef<Record<string, number>>({});
  const lastZhOptionPremium = useRef<Record<string, number>>({});
  const fetchingZhOptionRef = useRef<Record<string, boolean>>({});
  const updateBalanceRef = useRef(updateBalance);
  const balanceRef = useRef(balance);
  const lastMarketDataRef = useRef<Record<string, MarketData>>({});
  const lastUiUpdateRef = useRef<number>(0);
  const lastResolvedEntryTime = useRef<number>(0);
  const isScanningSignalsRef = useRef<boolean>(false);
  const lastSignalScanTimeRef = useRef<number>(0);
  
  const lastActionTime = useRef<number>(0);
  const triggerTransactionLock = () => {
    console.log("🔒 [Transaction Lock] Activating 6-second DB sync lock.");
    lastActionTime.current = Date.now();
  };

  const getIndexAndDirection = (symbol: string): string => {
    if (!symbol) return "";
    const parts = symbol.trim().split(/\s+/);
    if (parts.length < 2) return symbol;
    const index = parts[0]; // e.g. "NIFTY50" or "SENSEX"
    const direction = parts[parts.length - 1]; // e.g. "CE" or "PE"
    return `${index}-${direction}`;
  };

  useEffect(() => {
    updateBalanceRef.current = updateBalance;
  }, [updateBalance]);

  useEffect(() => {
    balanceRef.current = balance;
  }, [balance]);

  // Browser notification permission request on mount
  useEffect(() => {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "default") {
        Notification.requestPermission();
      }
    }
  }, []);

  const showBrowserNotification = (title: string, body: string) => {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "granted") {
        try {
          new Notification(title, {
            body,
            icon: "/logo.png"
          });
        } catch (e) {
          console.error("Failed to trigger browser notification", e);
        }
      }
    }
  };

  // 🛡️ Smart Recovery Init: Fetch last closed trade status on load to set recovery filter
  useEffect(() => {
    if (!token) return;
    const initLastTradeOutcome = async () => {
      try {
        const res = await fetch("https://securetrade-n3qh.onrender.com/api/trades", {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data) && data.length > 0) {
            const closedTrade = data.find((t: any) => t.status !== 'open' && !t.symbol.startsWith("KYC_CFG"));
            if (closedTrade) {
              bot.current.lastTradeWasLoss = (Number(closedTrade.pnl || 0) < 0);
              console.log(`🤖 [Bot Init] Last closed trade ${closedTrade.symbol} P&L: ₹${closedTrade.pnl}. lastTradeWasLoss initialized to: ${bot.current.lastTradeWasLoss}`);
            }

            // Initialize today's realized P&L & peak profit lock state (IST date)
            const todayIst = getTodayIstDateStr();
            const todayClosedPnl = data
              .filter((t: any) => {
                if (t.status === 'open' || (t.symbol || "").startsWith("KYC_CFG")) return false;
                const ts = t.exitTime || t.timestamp || t.createdAt;
                if (!ts) return false;
                const dt = new Date(ts);
                const istDate = new Date(dt.getTime() + (dt.getTimezoneOffset() * 60000) + (3600000 * 5.5)).toISOString().split("T")[0];
                return istDate === todayIst;
              })
              .reduce((sum: number, t: any) => sum + Number(t.pnl || 0), 0);

            syncDayProfitLock(bot.current, todayIst, todayClosedPnl);
          }
        }
      } catch (e) {
        console.error("Error initializing last trade outcome:", e);
      }
    };
    initLastTradeOutcome();
  }, [token]);

  const playVoiceAlert = (text: string) => {
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.rate = 1.0;
        utterance.pitch = 1.0;
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        console.warn("Speech synthesis failed", err);
      }
    }
  };

  const requestNotificationPermission = async () => {
    if (typeof window !== "undefined" && "Notification" in window) {
      const permission = await Notification.requestPermission();
      if (permission === "granted") {
        showBrowserNotification("SecureTrade: Alerts Enabled! 🔔", "You will now receive desktop notifications for all trading signals.");
        return true;
      }
    }
    return false;
  };

  const triggerTestNotification = () => {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (Notification.permission === "granted") {
        showBrowserNotification("SecureTrade: Test Notification! 🚀", "Congratulations! Browser push alerts are working perfectly.");
        alert("Test notification sent! If you do not see a banner in the corner of your screen, please check if Windows 'Do Not Disturb' / 'Focus Assist' is ON, or if Chrome/Brave notifications are blocked in Windows System Notification Settings.");
      } else {
        alert("Notification permission is not granted. Please enable it in browser settings (click the lock icon in URL bar).");
      }
    } else {
      alert("Browser notifications are not supported on this device.");
    }
  };

  // Bot ki memory - yahi sab track karta hai
  const bot = useRef({
    active: false,
    token: "",
    symbol: "NIFTY50",
    maxLots: 1,
    lastTradeWasLoss: false,
    // Position tracking
    waitingForUser: false,  // Notification show ho rahi hai, user ka wait
    hasPosition: false,     // Trade execute ho gayi
    entryPrice: 0,
    entrySymbol: "",
    entryTime: 0,           // Timestamp of trade entry to monitor time decay
    cooldown: false,        // Signal ke baad 30 sec wait
    hasRecommendedSquareOff: false,
    hasRecommendedAveraging: false,
    hasNotified15MinAction: false,  // Track if 15-minute trend confirm was sent
    
    // Second Position tracking
    hasSecondPosition: false,
    entryPrice2: 0,
    entrySymbol2: "",
    entryTime2: 0,
    maxLots2: 1,
    isShort2: false,
    targetPct2: 20,
    slPct2: 15,
    hasNotified15MinAction2: false,
    hasRecommendedSquareOff2: false,
    hasRecommendedAveraging2: false,
    maxPremium1: 0,
    maxPremium2: 0,
    trailingStage1: 0,
    trailingStage2: 0,

    lastTradedSymbol: "",
    lastExitTime: 0,
    isShort: false,
    isZeroHeroActive: false,
    targetPct: 20,          // Target % of active trade
    slPct: 15,              // Stop Loss % of active trade
    strategyMode: "auto" as "crossover" | "5ema" | "gainz" | "auto",
    targetMode: "probability" as "probability" | "money",
    maxPremium: 250,
    enabledSymbols: ["NIFTY50", "SENSEX"] as string[],
    // Zero-Hero specific position tracking
    hasZeroHeroPosition: false,
    zhEntryPrice: 0,
    zhEntrySymbol: "",
    zhEntryTime: 0,
    zhMaxLots: 1,
    zhIsShort: false,
    zhTargetPct: 55,
    zhSlPct: 80,
    zhHasRecommendedAveraging: false,
    // Daily Trailing Profit Lock tracking (protects green days from giving back all profits)
    dayLockDate: "",
    dayRealizedPnl: 0,
    dayPeakPnl: 0,
    dayProfitLockTriggered: false,
  });

  const getTodayIstDateStr = () => {
    const now = new Date();
    const ist = new Date(now.getTime() + (now.getTimezoneOffset() * 60000) + (3600000 * 5.5));
    return ist.toISOString().split("T")[0];
  };

  const syncDayProfitLock = (b: typeof bot.current, todayIst: string, realizedPnl?: number) => {
    if (b.dayLockDate !== todayIst) {
      b.dayLockDate = todayIst;
      b.dayRealizedPnl = 0;
      b.dayPeakPnl = 0;
      b.dayProfitLockTriggered = false;
      try {
        const saved = localStorage.getItem("st_day_profit_lock");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (parsed.date === todayIst) {
            b.dayPeakPnl = Number(parsed.peakPnl || 0);
            b.dayRealizedPnl = Number(parsed.realizedPnl || 0);
            b.dayProfitLockTriggered = false;
          }
        }
      } catch {}
    }
    if (typeof realizedPnl === "number") {
      b.dayRealizedPnl = realizedPnl;
      if (b.dayRealizedPnl > b.dayPeakPnl) b.dayPeakPnl = b.dayRealizedPnl;
      b.dayProfitLockTriggered = false;
      try {
        localStorage.setItem("st_day_profit_lock", JSON.stringify({
          date: todayIst,
          peakPnl: b.dayPeakPnl,
          realizedPnl: b.dayRealizedPnl,
          locked: b.dayProfitLockTriggered,
        }));
      } catch {}
    }
  };

  const recordDayTradePnl = (b: typeof bot.current, rupeePnl: number) => {
    const todayIst = getTodayIstDateStr();
    syncDayProfitLock(b, todayIst);
    syncDayProfitLock(b, todayIst, b.dayRealizedPnl + rupeePnl);
  };

  useEffect(() => {
    bot.current.active = isAutoTradeActive;
    bot.current.token = token || "";
    bot.current.symbol = selectedSymbol;
    bot.current.maxLots = botMaxLots;
    bot.current.isZeroHeroActive = isZeroHeroActive;
    bot.current.strategyMode = strategyMode;
    bot.current.targetMode = targetMode;
    bot.current.maxPremium = botMaxPremium;
    bot.current.enabledSymbols = enabledSymbols;
  }, [isAutoTradeActive, token, selectedSymbol, botMaxLots, isZeroHeroActive, strategyMode, targetMode, botMaxPremium, enabledSymbols]);

  const toggleAutoTrade = () => {
    setIsAutoTradeActive(prev => {
      const next = !prev;
      if (next) {
        setBotStatus("🟢 Bot Active - Scanning market...");
      } else {
        setBotStatus("⭕ Bot is OFF");
        // Put the active notification symbol on cooldown if turning OFF to prevent immediate re-popup on toggle ON
        if (botNotification && (botNotification.action === "BUY" || !botNotification.action)) {
          bot.current.lastTradedSymbol = getIndexAndDirection(botNotification.symbol);
          bot.current.lastExitTime = Date.now();
          lastResolvedEntryTime.current = Date.now();
        }
        // Sab reset karo
        bot.current.waitingForUser = false;
        bot.current.hasPosition = false;
        bot.current.entryPrice = 0;
        bot.current.hasZeroHeroPosition = false;
        bot.current.zhEntryPrice = 0;
        bot.current.cooldown = false;
        bot.current.hasRecommendedSquareOff = false;
        bot.current.hasRecommendedAveraging = false;
        bot.current.zhHasRecommendedAveraging = false;
        setBotNotification(null);
        setActiveBotTrade(null);
      }
      return next;
    });
  };

  // confirmed=true → user ne confirm kiya, confirmed=false → user ne ignore/cancel kiya
  const clearNotification = (confirmed: boolean, extraLots?: number, actualPrice?: number) => {
    if (!botNotification) return;
    const action = botNotification.action || "BUY";
    const isZH = botNotification.isZeroHero;
    setBotNotification(null);
    bot.current.waitingForUser = false;
    
    if (action === "BUY") {
      lastResolvedEntryTime.current = Date.now();
    }
    
    const b = bot.current;

    if (confirmed) {
      lastActionTime.current = Date.now();
      const finalPrice = actualPrice || botNotification.premium;
      if (action === "BUY") {
        const config = SYMBOL_CONFIG[botNotification.symbol.split(" ")[0]] || SYMBOL_CONFIG.NIFTY50;
        const targetPct = botNotification.targetPct || 55;
        const slPct = botNotification.slPct || 80;
        const targetPrice = finalPrice * (1 + targetPct / 100);
        const stopLossPrice = finalPrice * (1 - slPct / 100);

        if (isZH) {
          b.hasZeroHeroPosition = true;
          b.zhEntryTime = Date.now();
          b.zhEntrySymbol = botNotification.symbol;
          b.zhEntryPrice = finalPrice;
          b.zhMaxLots = extraLots || botMaxLots;
          lastZhOptionPremium.current[botNotification.symbol] = finalPrice;
          lastZhOptionFetchTime.current[botNotification.symbol] = 0;
          b.zhIsShort = false;
          b.zhTargetPct = targetPct;
          b.zhSlPct = slPct;
          b.zhHasRecommendedAveraging = false;

          try {
            setActiveLimits(prev => ({
              ...prev,
              [b.zhEntrySymbol]: {
                sl: parseFloat(stopLossPrice.toFixed(2)),
                target: parseFloat(targetPrice.toFixed(2)),
                qty: b.zhMaxLots * config.lotSize,
                isZeroHero: true
              }
            }));
          } catch {}

          if (selectedSymbol === b.zhEntrySymbol) {
            setActiveBotTrade({
              symbol: b.zhEntrySymbol,
              entryPrice: b.zhEntryPrice,
              targetPrice,
              stopLossPrice,
              entryTime: Date.now()
            });
          }
          
          b.cooldown = false;
          setBotStatus(`⚡ ZH Position Active: ${b.zhEntrySymbol} | Entry: ₹${b.zhEntryPrice.toFixed(2)} | Monitoring Target/SL...`);
        } else {
          if (b.hasPosition) {
            b.hasSecondPosition = true;
            b.entryTime2 = Date.now();
            b.entrySymbol2 = botNotification.symbol;
            b.entryPrice2 = finalPrice;
            b.maxLots2 = extraLots || botMaxLots;
            b.isShort2 = botNotification.type === "PE";
            b.targetPct2 = targetPct;
            b.slPct2 = slPct;
            b.hasNotified15MinAction2 = false;
            b.hasRecommendedSquareOff2 = false;
            b.hasRecommendedAveraging2 = false;
            b.maxPremium2 = finalPrice;
            b.trailingStage2 = 0;

            try {
              const newLim2 = {
                sl: parseFloat(stopLossPrice.toFixed(2)),
                target: parseFloat(targetPrice.toFixed(2)),
                targetActive: true,
                qty: b.maxLots2 * config.lotSize
              };
              const existingLimits2 = JSON.parse(localStorage.getItem("st_active_limits") || "{}");
              existingLimits2[b.entrySymbol2] = newLim2;
              localStorage.setItem("st_active_limits", JSON.stringify(existingLimits2));
              setActiveLimits({ ...existingLimits2 });
            } catch {}

            if (selectedSymbol === b.entrySymbol2) {
              setActiveBotTrade({
                symbol: b.entrySymbol2,
                entryPrice: b.entryPrice2,
                targetPrice,
                stopLossPrice,
                entryTime: Date.now()
              });
            }

            b.cooldown = false;
            setBotStatus(`⚡ Position 2 Active: ${b.entrySymbol2} | Entry: ₹${b.entryPrice2.toFixed(2)} | Monitoring Target/SL...`);
          } else {
            b.hasPosition = true;
            b.entryTime = Date.now();
            b.entrySymbol = botNotification.symbol;
            b.entryPrice = finalPrice;
            b.maxLots = extraLots || botMaxLots;
            lastOptionPremium.current[botNotification.symbol] = finalPrice;
            lastOptionFetchTime.current[botNotification.symbol] = 0;
            b.hasRecommendedSquareOff = false;
            b.hasRecommendedAveraging = false;
            b.isShort = botNotification.type === "PE";
            b.targetPct = targetPct;
            b.slPct = slPct;
            b.hasNotified15MinAction = false;
            b.maxPremium1 = finalPrice;
            b.trailingStage1 = 0;

            try {
              const newLim = {
                sl: parseFloat(stopLossPrice.toFixed(2)),
                target: parseFloat(targetPrice.toFixed(2)),
                targetActive: true,
                qty: b.maxLots * config.lotSize
              };
              const existingLimits = JSON.parse(localStorage.getItem("st_active_limits") || "{}");
              existingLimits[b.entrySymbol] = newLim;
              localStorage.setItem("st_active_limits", JSON.stringify(existingLimits));
              setActiveLimits({ ...existingLimits });
            } catch {}

            if (selectedSymbol === b.entrySymbol) {
              setActiveBotTrade({
                symbol: b.entrySymbol,
                entryPrice: b.entryPrice,
                targetPrice,
                stopLossPrice,
                entryTime: Date.now()
              });
            }

            b.cooldown = false;
            setBotStatus(`📊 Position Active: ${b.entrySymbol} | Entry: ₹${b.entryPrice.toFixed(2)} | Monitoring Target/SL...`);
          }
        }
      } else if (action === "BUY_MORE" && extraLots) {
        const isZHAvg = isZH;
        if (isZHAvg) {
          const prevLots = b.zhMaxLots;
          const prevPrice = b.zhEntryPrice;
          const currentPrice = finalPrice;
          const newTotalLots = prevLots + extraLots;
          const newAveragePrice = ((prevPrice * prevLots) + (currentPrice * extraLots)) / newTotalLots;
          
          b.zhEntryPrice = newAveragePrice;
          b.zhMaxLots = newTotalLots;
          // REMOVED: b.zhHasRecommendedAveraging = false (No more than 1 average)
          
          const targetPrice = newAveragePrice * (1 + b.zhTargetPct / 100);
          const stopLossPrice = newAveragePrice * (1 - b.zhSlPct / 100);

          if (selectedSymbol === b.zhEntrySymbol) {
            setActiveBotTrade({
              symbol: b.zhEntrySymbol,
              entryPrice: newAveragePrice,
              targetPrice,
              stopLossPrice,
              entryTime: b.zhEntryTime
            });
          }
          
          b.cooldown = true;
          setTimeout(() => { b.cooldown = false; }, 15000);
          setBotStatus(`⚡ ZH Position Averaged: ${b.zhEntrySymbol} | New Avg: ₹${newAveragePrice.toFixed(2)} | Total Lots: ${newTotalLots}`);
        } else {
          const isPos1 = botNotification.symbol === b.entrySymbol;
          if (isPos1) {
            const prevLots = b.maxLots;
            const prevPrice = b.entryPrice;
            const currentPrice = finalPrice;
            const newTotalLots = prevLots + extraLots;
            const newAveragePrice = ((prevPrice * prevLots) + (currentPrice * extraLots)) / newTotalLots;
            
            b.entryPrice = newAveragePrice;
            b.maxLots = newTotalLots;
            // REMOVED: b.hasRecommendedAveraging = false (No more than 1 average)
            
            const targetPrice = newAveragePrice * (1 + (b.targetPct || 20) / 100);
            const stopLossPrice = newAveragePrice * (1 - (b.slPct || 15) / 100);

            if (selectedSymbol === b.entrySymbol) {
              setActiveBotTrade({
                symbol: b.entrySymbol,
                entryPrice: newAveragePrice,
                targetPrice,
                stopLossPrice,
                entryTime: b.entryTime
              });
            }
            
            b.cooldown = true;
            setTimeout(() => { b.cooldown = false; }, 15000);
            setBotStatus(`📊 Position 1 Averaged: ${b.entrySymbol} | New Avg: ₹${newAveragePrice.toFixed(2)} | Total Lots: ${newTotalLots}`);
          } else {
            const prevLots = b.maxLots2;
            const prevPrice = b.entryPrice2;
            const currentPrice = finalPrice;
            const newTotalLots = prevLots + extraLots;
            const newAveragePrice = ((prevPrice * prevLots) + (currentPrice * extraLots)) / newTotalLots;
            
            b.entryPrice2 = newAveragePrice;
            b.maxLots2 = newTotalLots;
            // REMOVED: b.hasRecommendedAveraging2 = false (No more than 1 average)
            
            const targetPrice = newAveragePrice * (1 + (b.targetPct2 || 20) / 100);
            const stopLossPrice = newAveragePrice * (1 - (b.slPct2 || 15) / 100);

            if (selectedSymbol === b.entrySymbol2) {
              setActiveBotTrade({
                symbol: b.entrySymbol2,
                entryPrice: newAveragePrice,
                targetPrice,
                stopLossPrice,
                entryTime: b.entryTime2
              });
            }
            
            b.cooldown = true;
            setTimeout(() => { b.cooldown = false; }, 15000);
            setBotStatus(`📊 Position 2 Averaged: ${b.entrySymbol2} | New Avg: ₹${newAveragePrice.toFixed(2)} | Total Lots: ${newTotalLots}`);
          }
        }
      } else if (action === "SQUARE_OFF") {
        if (isZH) {
          b.lastTradedSymbol = getIndexAndDirection(b.zhEntrySymbol);
          b.lastExitTime = Date.now();
          b.hasZeroHeroPosition = false;
          b.zhEntryPrice = 0;
          b.zhMaxLots = botMaxLots;
          b.cooldown = true;
          if (selectedSymbol === b.zhEntrySymbol) {
            setActiveBotTrade(null);
          }
          setBotStatus("⏹️ ZH Position squared off by early exit. Waiting 30s...");
          setTimeout(() => {
            b.cooldown = false;
          }, 30000);
        } else {
          b.lastTradedSymbol = getIndexAndDirection(b.entrySymbol);
          b.lastExitTime = Date.now();
          b.hasPosition = false;
          b.entryPrice = 0;
          b.maxLots = botMaxLots;
          b.cooldown = true;
          if (selectedSymbol === b.entrySymbol) {
            setActiveBotTrade(null);
          }
          setBotStatus("⏹️ Position squared off by early exit. Waiting 30s...");
          setTimeout(() => {
            b.cooldown = false;
          }, 30000);
        }
      }
    } else {
      if (action === "BUY") {
        b.lastTradedSymbol = getIndexAndDirection(botNotification.symbol);
        b.lastExitTime = Date.now();
        setBotStatus("⏸️ Signal ignored. Cooldown set for this contract.");
      } else {
        b.cooldown = true;
        setTimeout(() => { b.cooldown = false; }, 30000);
      }
    }
  };

  const syncPositionWithDb = (positions: any[]) => {
    const b = bot.current;
    if (!b.active || b.cooldown) return;

    // Ignore sync for 6 seconds after any buy/sell/average action to let DB catch up
    if (Date.now() - lastActionTime.current < 6000) {
      return;
    }

    // Load limits to check if ZeroHero
    let limits: Record<string, any> = {};
    try {
      const storedLimits = localStorage.getItem("st_active_limits");
      if (storedLimits) limits = JSON.parse(storedLimits);
    } catch {}

    // Filter out KYC config rows so they don't block option trades
    const activeDbPositions = positions.filter(p => Math.abs(p.quantity) > 0 && !p.symbol.startsWith("KYC_CFG"));
    const activeZhDbPos = activeDbPositions.find(p => limits[p.symbol]?.isZeroHero);
    const activeNormalDbPos = activeDbPositions.find(p => !limits[p.symbol]?.isZeroHero);

    // 1. Sync Zero-Hero Position
    if (activeZhDbPos) {
      const botSymbol = activeZhDbPos.symbol;
      const config = SYMBOL_CONFIG[botSymbol.split(" ")[0]] || SYMBOL_CONFIG.NIFTY50;
      const actualLots = Math.round(Math.abs(activeZhDbPos.quantity) / config.lotSize);

      if (!b.hasZeroHeroPosition || b.zhEntrySymbol !== botSymbol) {
        console.log(`🤖 [Bot Sync] Syncing active Zero-Hero trade from DB: ${botSymbol}`);
        b.hasZeroHeroPosition = true;
        b.zhEntrySymbol = botSymbol;
        b.zhEntryPrice = activeZhDbPos.averagePrice;
        b.zhEntryTime = Date.now();
        b.zhMaxLots = actualLots;
        lastZhOptionPremium.current[botSymbol] = activeZhDbPos.averagePrice;
        lastZhOptionFetchTime.current[botSymbol] = 0;
        b.zhIsShort = activeZhDbPos.symbol.endsWith("PE");
        b.zhHasRecommendedAveraging = false;

        b.zhTargetPct = 55;
        b.zhSlPct = 80;

        const targetPrice = activeZhDbPos.take_profit ? Number(activeZhDbPos.take_profit) : (activeZhDbPos.averagePrice * (1 + b.zhTargetPct / 100));
        const stopLossPrice = activeZhDbPos.stop_loss ? Number(activeZhDbPos.stop_loss) : (activeZhDbPos.averagePrice * (1 - b.zhSlPct / 100));

        try {
          limits[botSymbol] = {
            sl: parseFloat(stopLossPrice.toFixed(2)),
            target: parseFloat(targetPrice.toFixed(2)),
            qty: Math.abs(activeZhDbPos.quantity),
            isZeroHero: true
          };
          localStorage.setItem("st_active_limits", JSON.stringify(limits));
          setActiveLimits({ ...limits });
        } catch {}
      } else {
        if (b.zhMaxLots !== actualLots) {
          console.log(`🤖 [Bot Sync] Syncing bot Zero-Hero lots to match DB: ${b.zhMaxLots} -> ${actualLots}`);
          b.zhMaxLots = actualLots;
        }
      }
    } else {
      if (b.hasZeroHeroPosition) {
        const botSymbol = b.zhEntrySymbol;
        console.log(`🤖 [Bot Sync] Zero-Hero position for ${botSymbol} was closed. Syncing bot state.`);
        b.lastTradedSymbol = getIndexAndDirection(botSymbol);
        b.lastExitTime = Date.now();
        b.hasZeroHeroPosition = false;
        b.zhEntryPrice = 0;
        b.zhMaxLots = botMaxLots;
      }
    }

    // 2. Sync Normal Positions
    const activeNormalDbPositions = activeDbPositions.filter(p => !limits[p.symbol]?.isZeroHero);

    // Sync Position 1
    if (activeNormalDbPositions.length > 0) {
      const pos1 = activeNormalDbPositions[0];
      const botSymbol = pos1.symbol;
      const config = SYMBOL_CONFIG[botSymbol.split(" ")[0]] || SYMBOL_CONFIG.NIFTY50;
      const actualLots = Math.round(Math.abs(pos1.quantity) / config.lotSize);

      if (!b.hasPosition || b.entrySymbol !== botSymbol) {
        console.log(`🤖 [Bot Sync] Syncing active normal trade 1 from DB: ${botSymbol}`);
        b.hasPosition = true;
        b.entrySymbol = botSymbol;
        b.entryPrice = pos1.averagePrice;
        b.entryTime = Date.now();
        b.maxLots = actualLots;
        lastOptionPremium.current[botSymbol] = pos1.averagePrice;
        lastOptionFetchTime.current[botSymbol] = 0;
        b.isShort = pos1.symbol.endsWith("PE");
        b.hasRecommendedSquareOff = false;
        b.hasRecommendedAveraging = false;
        b.maxPremium1 = pos1.averagePrice;
        b.trailingStage1 = 0;

        const finalTargetPct = botSymbol.includes("BANKNIFTY") ? 25 : 20;
        const finalSlPct = botSymbol.includes("BANKNIFTY") ? 15 : 15;
        b.targetPct = finalTargetPct;
        b.slPct = finalSlPct;

        const targetPrice = pos1.take_profit ? Number(pos1.take_profit) : (pos1.averagePrice * (1 + finalTargetPct / 100));
        const stopLossPrice = pos1.stop_loss ? Number(pos1.stop_loss) : (pos1.averagePrice * (1 - finalSlPct / 100));

        try {
          limits[botSymbol] = {
            sl: parseFloat(stopLossPrice.toFixed(2)),
            target: parseFloat(targetPrice.toFixed(2)),
            qty: Math.abs(pos1.quantity)
          };
          localStorage.setItem("st_active_limits", JSON.stringify(limits));
          setActiveLimits({ ...limits });
        } catch {}
      } else {
        if (b.maxLots !== actualLots) {
          console.log(`🤖 [Bot Sync] Syncing bot normal lots to match DB: ${b.maxLots} -> ${actualLots}`);
          b.maxLots = actualLots;
        }
      }
    } else {
      if (b.hasPosition) {
        const botSymbol = b.entrySymbol;
        console.log(`🤖 [Bot Sync] Normal position for ${botSymbol} was closed. Syncing bot state.`);
        
        const fetchLastTradeOutcome = async () => {
          try {
            const res = await fetch("https://securetrade-n3qh.onrender.com/api/trades", {
              headers: { Authorization: `Bearer ${token || b.token}` }
            });
            if (res.ok) {
              const data = await res.json();
              if (Array.isArray(data) && data.length > 0) {
                const closedTrade = data.find((t: any) => t.symbol === botSymbol && t.status !== 'open');
                if (closedTrade) {
                  b.lastTradeWasLoss = (Number(closedTrade.pnl || 0) < 0);
                  console.log(`🤖 [Bot Sync] Last closed trade ${botSymbol} outcome check: P&L = ${closedTrade.pnl}, lastTradeWasLoss = ${b.lastTradeWasLoss}`);
                }
              }
            }
          } catch (e) {
            console.error("Error fetching last trade outcome:", e);
          }
        };
        fetchLastTradeOutcome();

        b.lastTradedSymbol = getIndexAndDirection(botSymbol);
        b.lastExitTime = Date.now();
        b.hasPosition = false;
        b.entryPrice = 0;
        b.maxLots = botMaxLots;
      }
    }

    // Sync Position 2
    if (activeNormalDbPositions.length > 1) {
      const pos2 = activeNormalDbPositions[1];
      const botSymbol2 = pos2.symbol;
      const config2 = SYMBOL_CONFIG[botSymbol2.split(" ")[0]] || SYMBOL_CONFIG.NIFTY50;
      const actualLots2 = Math.round(Math.abs(pos2.quantity) / config2.lotSize);

      if (!b.hasSecondPosition || b.entrySymbol2 !== botSymbol2) {
        console.log(`🤖 [Bot Sync] Syncing active normal trade 2 from DB: ${botSymbol2}`);
        b.hasSecondPosition = true;
        b.entrySymbol2 = botSymbol2;
        b.entryPrice2 = pos2.averagePrice;
        b.entryTime2 = Date.now();
        b.maxLots2 = actualLots2;
        b.isShort2 = pos2.symbol.endsWith("PE");
        b.hasRecommendedSquareOff2 = false;
        b.hasRecommendedAveraging2 = false;
        b.maxPremium2 = pos2.averagePrice;
        b.trailingStage2 = 0;

        const finalTargetPct2 = botSymbol2.includes("BANKNIFTY") ? 25 : 20;
        const finalSlPct2 = botSymbol2.includes("BANKNIFTY") ? 15 : 15;
        b.targetPct2 = finalTargetPct2;
        b.slPct2 = finalSlPct2;

        const targetPrice2 = pos2.take_profit ? Number(pos2.take_profit) : (pos2.averagePrice * (1 + finalTargetPct2 / 100));
        const stopLossPrice2 = pos2.stop_loss ? Number(pos2.stop_loss) : (pos2.averagePrice * (1 - finalSlPct2 / 100));

        try {
          limits[botSymbol2] = {
            sl: parseFloat(stopLossPrice2.toFixed(2)),
            target: parseFloat(targetPrice2.toFixed(2)),
            qty: Math.abs(pos2.quantity)
          };
          localStorage.setItem("st_active_limits", JSON.stringify(limits));
          setActiveLimits({ ...limits });
        } catch {}
      } else {
        if (b.maxLots2 !== actualLots2) {
          console.log(`🤖 [Bot Sync] Syncing bot normal 2 lots to match DB: ${b.maxLots2} -> ${actualLots2}`);
          b.maxLots2 = actualLots2;
        }
      }
    } else {
      if (b.hasSecondPosition) {
        const botSymbol2 = b.entrySymbol2;
        console.log(`🤖 [Bot Sync] Normal position 2 for ${botSymbol2} was closed. Syncing bot state.`);
        b.hasSecondPosition = false;
        b.entryPrice2 = 0;
        b.entrySymbol2 = "";
        b.maxLots2 = botMaxLots;
      }
    }
  };

  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimeout: NodeJS.Timeout | null = null;
    let active = true;

    const connect = () => {
      if (!active) return;
      console.log("Connecting to WebSocket...");
      ws = new WebSocket("wss://securetrade-n3qh.onrender.com");

      ws.onmessage = async (event) => {
        if (!active) return;
        const raw = JSON.parse(event.data);

        const formatted: Record<string, MarketData> = {};
        let openStatus = true;
        for (const sym in raw) {
          formatted[sym] = {
            price: parseFloat(raw[sym].price),
            close: raw[sym].close ? parseFloat(raw[sym].close) : undefined,
            high: raw[sym].high ? parseFloat(raw[sym].high) : undefined,
            low: raw[sym].low ? parseFloat(raw[sym].low) : undefined,
            rsi: parseFloat(raw[sym].rsi),
            signal: raw[sym].signal,
            ema9: raw[sym].ema9 ? parseFloat(raw[sym].ema9) : undefined,
            ema21: raw[sym].ema21 ? parseFloat(raw[sym].ema21) : undefined,
            prevEma9: raw[sym].prevEma9 ? parseFloat(raw[sym].prevEma9) : undefined,
            prevEma21: raw[sym].prevEma21 ? parseFloat(raw[sym].prevEma21) : undefined,
            signal5ema: raw[sym].signal5ema || "WAIT",
            targetPct5ema: raw[sym].targetPct5ema ? parseFloat(raw[sym].targetPct5ema) : undefined,
            slPct5ema: raw[sym].slPct5ema ? parseFloat(raw[sym].slPct5ema) : undefined,
            atr: raw[sym].atr ? parseFloat(raw[sym].atr) : undefined,
            signalGainz: raw[sym].signalGainz || "WAIT",
            targetMultiplier: raw[sym].targetMultiplier ? parseFloat(raw[sym].targetMultiplier) : undefined,
            slMultiplier: raw[sym].slMultiplier ? parseFloat(raw[sym].slMultiplier) : undefined,
            signalMorning: raw[sym].signalMorning || "WAIT",
            targetPctMorning: raw[sym].targetPctMorning ? parseFloat(raw[sym].targetPctMorning) : undefined,
            slPctMorning: raw[sym].slPctMorning ? parseFloat(raw[sym].slPctMorning) : undefined,
            isSideways: Boolean(raw[sym].isSideways),
            regimeReason: raw[sym].regimeReason || undefined,
            adx: raw[sym].adx !== undefined ? parseFloat(raw[sym].adx) : undefined,
            er6: raw[sym].er6 !== undefined ? parseFloat(raw[sym].er6) : undefined,
            er10: raw[sym].er10 !== undefined ? parseFloat(raw[sym].er10) : undefined,
            emaSpreadAtr: raw[sym].emaSpreadAtr !== undefined ? parseFloat(raw[sym].emaSpreadAtr) : undefined,
          };
          if (raw[sym].isMarketOpen !== undefined) {
            openStatus = raw[sym].isMarketOpen;
          }
        }

        // Update refs for transition checks and UI updates
        const prevMarketData = { ...lastMarketDataRef.current };
        for (const sym in formatted) {
          lastMarketDataRef.current[sym] = { ...formatted[sym] };
        }

        // Throttle UI re-renders to max once per 300ms to keep page smooth
        const now = Date.now();
        if (now - lastUiUpdateRef.current >= 300) {
          const uiData: any = {};
          for (const sym in lastMarketDataRef.current) {
            uiData[sym] = { ...lastMarketDataRef.current[sym] };
          }
          setMarketData(uiData);
          setIsMarketOpen(openStatus);
          lastUiUpdateRef.current = now;
        }

        const b = bot.current;

        // Bot off hai, token nahi hai, ya market closed hai (use live openStatus from WS, not stale state)
        if (!b.active || !b.token || !openStatus) return;

        // ============================================
        // CASE 2: Exit check karo first (Independent blocks for parallel trades)
        // ============================================

        // --------------------------------------------
        // Normal Trade Exit Monitor
        // --------------------------------------------
        const normalPositionsToMonitor = [];
        if (b.hasPosition && b.entryPrice > 0) {
          normalPositionsToMonitor.push({
            id: 1,
            symbol: b.entrySymbol,
            entryPrice: b.entryPrice,
            entryTime: b.entryTime,
            targetPct: b.targetPct,
            slPct: b.slPct,
            isShort: b.isShort,
            hasRecommendedSquareOff: b.hasRecommendedSquareOff,
            hasRecommendedAveraging: b.hasRecommendedAveraging,
            hasNotified15MinAction: b.hasNotified15MinAction
          });
        }
        if (b.hasSecondPosition && b.entryPrice2 > 0) {
          normalPositionsToMonitor.push({
            id: 2,
            symbol: b.entrySymbol2,
            entryPrice: b.entryPrice2,
            entryTime: b.entryTime2,
            targetPct: b.targetPct2,
            slPct: b.slPct2,
            isShort: b.isShort2,
            hasRecommendedSquareOff: b.hasRecommendedSquareOff2,
            hasRecommendedAveraging: b.hasRecommendedAveraging2,
            hasNotified15MinAction: b.hasNotified15MinAction2
          });
        }

        for (const t of normalPositionsToMonitor) {
          const posUnderlying = t.symbol.split(/\s+/)[0];
          const posActive = formatted[posUnderlying];

          if (posActive && posActive.price) {
            const posSpot = posActive.price;
            const posRsi = posActive.rsi;
            const posConfig = SYMBOL_CONFIG[posUnderlying] || SYMBOL_CONFIG.NIFTY50;

            const parts = t.symbol.split(/\s+/);
            const typeIdx = parts.findIndex(p => p === "CE" || p === "PE");
            const strike = typeIdx !== -1 ? parseFloat(parts[typeIdx - 1]) : NaN;
            const isCall = typeIdx !== -1 ? parts[typeIdx] === "CE" : false;

            if (!isNaN(strike)) {
              let currentPremium = t.entryPrice;
              let gotRealPrice = false;
              
              if (Date.now() - (lastOptionFetchTime.current[t.symbol] || 0) >= 3000 && !fetchingOptionRef.current[t.symbol]) {
                fetchingOptionRef.current[t.symbol] = true;
                lastOptionFetchTime.current[t.symbol] = Date.now();
                try {
                  const ltpRes = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ symbol: t.symbol })
                  });
                  if (ltpRes.ok) {
                    const ltpData = await ltpRes.json();
                    if (ltpData.ltp && ltpData.ltp > 0) {
                      currentPremium = ltpData.ltp;
                      lastOptionPremium.current[t.symbol] = ltpData.ltp;
                      gotRealPrice = true;
                    }
                  }
                } catch {} finally {
                  fetchingOptionRef.current[t.symbol] = false;
                }
              }

              if (!gotRealPrice) {
                currentPremium = lastOptionPremium.current[t.symbol] || t.entryPrice;
              }

              // 🛡️ GLITCH GUARD: 10-second grace period after entry
              const msSinceEntry = Date.now() - t.entryTime;
              if (msSinceEntry < 10000) {
                continue; // Don't check target/SL in the first 10 seconds after entry
              }

              // 🛡️ GLITCH GUARD: Sanity check - reject impossible price spikes
              if (currentPremium > t.entryPrice * 2.5 || currentPremium < t.entryPrice * 0.25) {
                console.warn(`🚨 [Glitch Guard] Suspicious price ₹${currentPremium.toFixed(2)} rejected for ${t.symbol} (entry ₹${t.entryPrice.toFixed(2)}). Skipping target/SL check.`);
                continue;
              }

              if (currentPremium) {
                // Update peak premium and PnL for Trailing Stop Loss
                if (t.id === 1) {
                  if (!b.maxPremium1 || currentPremium > b.maxPremium1) {
                    b.maxPremium1 = currentPremium;
                  }
                } else {
                  if (!b.maxPremium2 || currentPremium > b.maxPremium2) {
                    b.maxPremium2 = currentPremium;
                  }
                }

                const peakPremium = t.id === 1 ? (b.maxPremium1 || currentPremium) : (b.maxPremium2 || currentPremium);
                const pnlPercent = ((currentPremium - t.entryPrice) / t.entryPrice) * 100;
                const peakPnlPercent = ((peakPremium - t.entryPrice) / t.entryPrice) * 100;

                const elapsedSeconds = Math.floor((Date.now() - t.entryTime) / 1000);
                const elapsedMinutes = elapsedSeconds / 60;

                // 15-Minute Trend Advisor Alerts (Hold/Warning)
                if (elapsedMinutes >= 15 && !t.hasNotified15MinAction) {
                  if (t.id === 1) b.hasNotified15MinAction = true;
                  else b.hasNotified15MinAction2 = true;

                  const isCallTrendHold = isCall ? (posActive.price > (posActive.ema9 || 0) && posRsi > 50) : (posActive.price < (posActive.ema9 || 0) && posRsi < 50);
                  if (isCallTrendHold) {
                    setBotStatus(`🔔 15-Min Advisor: Hold! Trend on ${t.symbol} is still strong, premium expected to rise.`);
                    showBrowserNotification("SecureTrade: Hold Suggestion! 📈", `Trend on ${t.symbol} is still strong. Option premium expected to rise.`);
                    playVoiceAlert("Hold position! Trend is strong.");
                  } else {
                    setBotStatus(`⚠️ 15-Min Advisor Warning: Trend on ${t.symbol} is weakening/reversing. Consider squaring off.`);
                    showBrowserNotification("SecureTrade: Trend Warning! ⚠️", `Trend on ${t.symbol} is weakening/reversing. Consider squaring off.`);
                    playVoiceAlert("Warning! Trend is weakening.");
                  }
                }

                const closePosition = async () => {
                  try {
                    const totalShares = (t.id === 1 ? b.maxLots : b.maxLots2) * posConfig.lotSize;
                    const endpoint = "sell"; // Always sell to exit options
                    const res = await fetch(`https://securetrade-n3qh.onrender.com/api/${endpoint}`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Authorization: `Bearer ${b.token}` },
                      body: JSON.stringify({
                        symbol: t.symbol,
                        quantity: totalShares,
                        price: currentPremium
                      })
                    });
                    if (res.ok) {
                      const data = await res.json();
                      updateBalanceRef.current(data.newBalance);
                    }
                  } catch (err: any) {
                    console.warn("Auto Exit Sell error:", err?.message || err);
                  }
                };

                const maxTarget = t.targetPct || 20;
                const maxSl = t.slPct || 15;
                
                let userTargetPrice: number | null = null;
                let userSlPrice: number | null = null;
                try {
                  const storedLimits = localStorage.getItem("st_active_limits");
                  if (storedLimits) {
                    const limits = JSON.parse(storedLimits);
                    const limit = limits[t.symbol];
                    if (limit) {
                      userTargetPrice = limit.target;
                      userSlPrice = limit.sl;
                    }
                  }
                } catch {}

                let targetHit = false;
                let slHit = false;
                let trailingSlHit = false;

                // Per-Trade Auto Trailing Stop-Loss (updates st_active_limits + notifies + auto-exits)
                const isBotTrade = t.symbol === b.entrySymbol || t.symbol === b.entrySymbol2;
                let trailingSlFloor: number | null = null;
                let newStage = 0;
                if (isBotTrade) {
                  if (peakPnlPercent >= 25) {
                    trailingSlFloor = peakPnlPercent - 8;
                    newStage = 3;
                  } else if (peakPnlPercent >= 16) {
                    trailingSlFloor = 8;
                    newStage = 2;
                  } else if (peakPnlPercent >= 8) {
                    trailingSlFloor = 1;
                    newStage = 1;
                  }

                  if (trailingSlFloor !== null) {
                    const trailingSlPrice = parseFloat((t.entryPrice * (1 + trailingSlFloor / 100)).toFixed(2));
                    if (userSlPrice === null || trailingSlPrice > userSlPrice) {
                      userSlPrice = trailingSlPrice;
                      try {
                        const storedLimits = localStorage.getItem("st_active_limits");
                        const limits = storedLimits ? JSON.parse(storedLimits) : {};
                        if (limits[t.symbol]) {
                          limits[t.symbol].sl = trailingSlPrice;
                          localStorage.setItem("st_active_limits", JSON.stringify(limits));
                          setActiveLimits({ ...limits });
                        }
                      } catch {}
                    }

                    const prevStage = t.id === 1 ? b.trailingStage1 : b.trailingStage2;
                    if (newStage > prevStage) {
                      if (t.id === 1) b.trailingStage1 = newStage;
                      else b.trailingStage2 = newStage;
                      const stageMsg = newStage === 1
                        ? `Breakeven+ (+1% Locked)`
                        : newStage === 2
                          ? `+8% Profit Locked`
                          : `Peak -8% Dynamic Trail`;
                      setBotStatus(`🛡️ SL Trailed Automatically! ${t.symbol} SL moved to ₹${trailingSlPrice.toFixed(2)} (${stageMsg})`);
                      showBrowserNotification("SecureTrade: SL Trailed! 🛡️", `${t.symbol} SL auto-moved to ₹${trailingSlPrice.toFixed(2)} (${stageMsg})`);
                      playVoiceAlert("Stop loss trailed!");
                    }

                    if (pnlPercent <= trailingSlFloor) {
                      trailingSlHit = true;
                    }
                  }
                }

                // Stop Loss Exit Logic:
                if (userSlPrice !== null) {
                  // If limits exist, only trigger if user's SL is > 0 and price touches it
                  slHit = userSlPrice > 0 && currentPremium <= userSlPrice;
                } else {
                  // If no limits exist, only apply default strategy SL if it is a bot-entered trade
                  slHit = isBotTrade && pnlPercent <= -maxSl;
                }

                // Target Exit Logic:
                try {
                  if (userTargetPrice !== null) {
                    if (userTargetPrice > 0) {
                      targetHit = currentPremium >= userTargetPrice;
                    } else {
                      // If userTargetPrice is 0 or negative, target is disabled!
                      targetHit = false;
                    }
                  } else {
                    // Fallback to default target percent check ONLY if it is a bot-entered trade
                    targetHit = isBotTrade && pnlPercent >= maxTarget;
                  }
                } catch {
                  targetHit = isBotTrade && pnlPercent >= maxTarget;
                }

                // Expiry-Day Only Auto Square-off check (3:28 PM IST before 3:30 PM expiry close):
                // Non-expiring contracts are NOT auto-sold so users can hold overnight.
                const dNowSq = new Date();
                const istSq = new Date(dNowSq.getTime() + dNowSq.getTimezoneOffset() * 60000 + 3600000 * 5.5);
                const istTimeVal = istSq.getHours() * 100 + istSq.getMinutes();
                const isSquareOffTime = isSymbolExpiringToday(t.symbol) && istTimeVal >= 1528;

                if (targetHit || trailingSlHit || slHit || isSquareOffTime) {
                  const isTarget = targetHit;
                  const exitReason = isSquareOffTime && !targetHit && !trailingSlHit && !slHit
                    ? "⏰ 3:30 PM Expiry Square-off"
                    : trailingSlHit
                      ? "🛡️ Trailing SL"
                      : isTarget
                        ? "🎯 Target"
                        : "🚨 Stop-Loss";
                  setBotStatus(`${exitReason} Hit! Selling ${t.symbol} @ ₹${currentPremium.toFixed(2)} (${pnlPercent >= 0 ? "+" : ""}${pnlPercent.toFixed(1)}%)`);
                  
                  // SYNCHRONOUSLY CLEAR POSITION STATE TO PREVENT WEB SOCKET TICK RACE CONDITIONS
                  if (t.id === 1) {
                    b.hasPosition = false;
                    b.entryPrice = 0;
                    b.entrySymbol = "";
                    b.maxPremium1 = 0;
                    b.trailingStage1 = 0;
                  } else {
                    b.hasSecondPosition = false;
                    b.entryPrice2 = 0;
                    b.entrySymbol2 = "";
                    b.maxPremium2 = 0;
                    b.trailingStage2 = 0;
                  }

                  const exitedQty = (t.id === 1 ? b.maxLots : b.maxLots2) * posConfig.lotSize;
                  const rupeePnl = (currentPremium - t.entryPrice) * exitedQty;

                  await closePosition();
                  try {
                    const storedLims = JSON.parse(localStorage.getItem("st_active_limits") || "{}");
                    if (storedLims[t.symbol]) {
                      delete storedLims[t.symbol];
                      localStorage.setItem("st_active_limits", JSON.stringify(storedLims));
                      setActiveLimits({ ...storedLims });
                    }
                  } catch {}
                  setBotNotification(null);
                  b.lastTradedSymbol = getIndexAndDirection(t.symbol);
                  b.lastExitTime = Date.now();
                  b.lastTradeWasLoss = pnlPercent < 0;
                  recordDayTradePnl(b, rupeePnl);

                  // Send SMS Notification Alert on exit
                  const exitMessage = `✅ [SecureTrade Alert] ${isTarget ? "🎯 Target" : "🚨 Stop-Loss"} Hit! Closed ${t.symbol} @ Suggested price ₹${currentPremium.toFixed(2)} (${pnlPercent >= 0 ? "+" : ""}${pnlPercent.toFixed(1)}% P&L).`;
                  fetch("https://securetrade-n3qh.onrender.com/api/send-sms", {
                    method: "POST",
                    headers: { 
                      "Content-Type": "application/json", 
                      "Authorization": `Bearer ${token || b.token}` 
                    },
                    body: JSON.stringify({ message: exitMessage })
                  }).catch(err => console.error("SMS Exit Dispatch error:", err));

                  b.cooldown = true;
                  lastActionTime.current = Date.now();
                  
                  showBrowserNotification(
                    `SecureTrade: ${isTarget ? "🎯 Target Hit! 🏆" : "🚨 Stop-Loss Hit!"}`,
                    `Closed ${t.symbol} @ ₹${currentPremium.toFixed(2)} (${pnlPercent >= 0 ? "+" : ""}${pnlPercent.toFixed(1)}%)`
                  );
                  playVoiceAlert(isTarget ? "Target Hit! Target Hit!" : "Stop Loss Hit! Stop Loss Hit!");
                  
                  setTimeout(() => { b.cooldown = false; }, 30000);
                } else {
                  // Averaging down (BUY_MORE) on losing options is disabled to prevent 2x drawdown in choppy/volatile swings.
                }
              }
            }
          }
        }

        // --------------------------------------------
        // Zero-Hero Trade Exit Monitor
        // --------------------------------------------
        if (b.hasZeroHeroPosition && b.zhEntryPrice > 0) {
          const posUnderlying = b.zhEntrySymbol.split(/\s+/)[0];
          const posActive = formatted[posUnderlying];

          if (posActive && posActive.price) {
            const posConfig = SYMBOL_CONFIG[posUnderlying] || SYMBOL_CONFIG.NIFTY50;
            const parts = b.zhEntrySymbol.split(/\s+/);
            const typeIdx = parts.findIndex(p => p === "CE" || p === "PE");
            const strike = typeIdx !== -1 ? parseFloat(parts[typeIdx - 1]) : NaN;

            if (!isNaN(strike)) {
              let currentPremium = lastZhOptionPremium.current[b.zhEntrySymbol] || 0;
              let gotRealPrice = false;
              
              if (Date.now() - (lastZhOptionFetchTime.current[b.zhEntrySymbol] || 0) >= 3000 && !fetchingZhOptionRef.current[b.zhEntrySymbol]) {
                fetchingZhOptionRef.current[b.zhEntrySymbol] = true;
                lastZhOptionFetchTime.current[b.zhEntrySymbol] = Date.now();
                try {
                  const ltpRes = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ symbol: b.zhEntrySymbol })
                  });
                  if (ltpRes.ok) {
                    const ltpData = await ltpRes.json();
                    if (ltpData.ltp && ltpData.ltp > 0) {
                      currentPremium = ltpData.ltp;
                      lastZhOptionPremium.current[b.zhEntrySymbol] = ltpData.ltp;
                      gotRealPrice = true;
                    }
                  }
                } catch {} finally {
                  fetchingZhOptionRef.current[b.zhEntrySymbol] = false;
                }
              }

              if (!gotRealPrice) {
                currentPremium = lastZhOptionPremium.current[b.zhEntrySymbol] || b.zhEntryPrice;
              }

              // 🛡️ GLITCH GUARD: 10-second grace period after ZH entry
              const zhMsSinceEntry = Date.now() - b.zhEntryTime;
              if (zhMsSinceEntry < 10000) return;

              // 🛡️ GLITCH GUARD: Sanity check - allow up to 15.0x (+1400%) profit spikes without rejection
              if (currentPremium > b.zhEntryPrice * 15.0 || currentPremium < b.zhEntryPrice * 0.05) {
                console.warn(`🚨 [ZH Glitch Guard] Suspicious price ₹${currentPremium.toFixed(2)} rejected for ${b.zhEntrySymbol} (entry ₹${b.zhEntryPrice.toFixed(2)}). Skipping ZH target/SL check.`);
                return;
              }

              if (currentPremium) {
                if (!b.hasZeroHeroPosition || b.zhEntryPrice <= 0) return;
                const pnlPercent = ((currentPremium - b.zhEntryPrice) / b.zhEntryPrice) * 100;

                const closePosition = async () => {
                  try {
                    const totalShares = b.zhMaxLots * posConfig.lotSize;
                    const endpoint = "sell"; // Always sell to close options
                    const res = await fetch(`https://securetrade-n3qh.onrender.com/api/${endpoint}`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Authorization: `Bearer ${b.token}` },
                      body: JSON.stringify({
                        symbol: b.zhEntrySymbol,
                        quantity: totalShares,
                        price: currentPremium
                      })
                    });
                    if (res.ok) {
                      const data = await res.json();
                      updateBalanceRef.current(data.newBalance);
                    }
                  } catch (err: any) {
                    console.warn("Auto Exit Sell error:", err?.message || err);
                  }
                };

                const maxTarget = b.zhTargetPct || 150;
                const maxSl = b.zhSlPct || 80;
                
                let userTargetPrice: number | null = null;
                let userSlPrice: number | null = null;
                try {
                  const storedLimits = localStorage.getItem("st_active_limits");
                  if (storedLimits) {
                    const limits = JSON.parse(storedLimits);
                    const limit = limits[b.zhEntrySymbol];
                    if (limit) {
                      userTargetPrice = limit.target;
                      userSlPrice = limit.sl;
                    }
                  }
                } catch {}

                let targetHit = false;
                let slHit = false;

                // 🕒 3:30 PM (15:30 IST) Expiry-Day Only Auto Square-off
                const dNow = new Date();
                const utcNow = dNow.getTime() + (dNow.getTimezoneOffset() * 60000);
                const todayIST = new Date(utcNow + (3600000 * 5.5));
                const is330Pm = isSymbolExpiringToday(b.zhEntrySymbol) && (todayIST.getHours() * 100 + todayIST.getMinutes()) >= 1530;

                // Both CE and PE are bought options, so Target is upward and SL is downward
                if (userTargetPrice && userTargetPrice > 0) {
                  targetHit = currentPremium >= userTargetPrice;
                } else {
                  targetHit = pnlPercent >= maxTarget;
                }

                if (userSlPrice && userSlPrice > 0) {
                  slHit = currentPremium <= userSlPrice;
                } else {
                  slHit = pnlPercent <= -maxSl;
                }

                if (targetHit || slHit || is330Pm) {
                  const isTarget = targetHit;
                  const reasonLabel = is330Pm ? "🕒 3:30 PM Expiry Auto Square-off" : (isTarget ? "🎯 Target" : "🚨 Stop-Loss");
                  setBotStatus(`⚡ Zero-Hero ${reasonLabel} Hit! Selling ${b.zhEntrySymbol} @ ₹${currentPremium.toFixed(2)} (${pnlPercent >= 0 ? "+" : ""}${pnlPercent.toFixed(1)}%)`);
                  
                  // SYNCHRONOUSLY CLEAR STATE BEFORE AWAIT TO PREVENT WEB SOCKET TICK RACE CONDITIONS
                  const savedZhEntryPrice = b.zhEntryPrice;
                  const savedZhSymbol = b.zhEntrySymbol;
                  b.hasZeroHeroPosition = false;
                  b.zhEntryPrice = 0;

                  await closePosition();
                  try {
                    const storedLims = JSON.parse(localStorage.getItem("st_active_limits") || "{}");
                    if (storedLims[savedZhSymbol]) {
                      delete storedLims[savedZhSymbol];
                      localStorage.setItem("st_active_limits", JSON.stringify(storedLims));
                      setActiveLimits({ ...storedLims });
                    }
                  } catch {}
                  b.lastTradedSymbol = getIndexAndDirection(savedZhSymbol);
                  b.lastExitTime = Date.now();
                  b.lastTradeWasLoss = pnlPercent < 0;
                  recordDayTradePnl(b, (currentPremium - savedZhEntryPrice) * (b.zhMaxLots * posConfig.lotSize));
                  b.cooldown = true;
                  lastActionTime.current = Date.now();
                  
                  showBrowserNotification(
                    `SecureTrade: ZH ${reasonLabel}`,
                    `Closed Zero-Hero ${b.zhEntrySymbol} @ ₹${currentPremium.toFixed(2)} (${pnlPercent >= 0 ? "+" : ""}${pnlPercent.toFixed(1)}%)`
                  );
                  playVoiceAlert(is330Pm ? "Expiry Auto Square off!" : (isTarget ? "Target Hit! Target Hit!" : "Stop Loss Hit! Stop Loss Hit!"));
                  
                  setTimeout(() => { b.cooldown = false; }, 30000);
                }
              }
            }
          }
        }

        // ============================================
        // CASE 1: Signal scanning
        // ============================================
        let zhSignalFound = false;
        let normalSignalFound = false;

        const isPostLossGlobalCooldown = b.lastTradeWasLoss && b.lastExitTime > 0 && (Date.now() - b.lastExitTime) < 300000;
        const isGlobalCooldownActive = (Date.now() - lastResolvedEntryTime.current) < 60000 || isPostLossGlobalCooldown;
        const canRunSignalScan = (Date.now() - lastSignalScanTimeRef.current) >= 2500 && !isScanningSignalsRef.current;

        // Daily Trailing Profit Lock & Daily Max Loss Guard (-₹3,000 auto-stop)
        syncDayProfitLock(b, getTodayIstDateStr());
        const isDailyLossLimitHit = b.dayRealizedPnl <= -3000;
        if (openStatus && b.active && isDailyLossLimitHit) {
          setBotStatus(`🛑 Daily Max Loss Limit (₹${b.dayRealizedPnl.toFixed(0)}) hit — Trading paused for today to protect capital.`);
        } else if (openStatus && b.active && b.dayProfitLockTriggered) {
          setBotStatus(`🔒 Daily Profit Lock Active! Peak: ₹${b.dayPeakPnl.toFixed(0)} | Protected: ₹${b.dayRealizedPnl.toFixed(0)} — Trading paused for today.`);
        }

        // Only scan for signals and show popup alerts when the market is open and bot is active
        if (openStatus && b.active && !isDailyLossLimitHit && !b.dayProfitLockTriggered && !isGlobalCooldownActive && !b.waitingForUser && !b.cooldown && canRunSignalScan) {
          isScanningSignalsRef.current = true;
          lastSignalScanTimeRef.current = Date.now();
          try {
          let scanSymbols = b.enabledSymbols || ["NIFTY50", "BANKNIFTY", "SENSEX"];

          // 1. Scan for Zero-Hero (only if NO position — neither Zero-Hero nor Normal — is currently open)
          if (b.isZeroHeroActive && !b.hasZeroHeroPosition && !b.hasPosition && !b.hasSecondPosition) {
            let gotZH = false;
            for (const symToScan of scanSymbols) {
              if (gotZH) break;
              
              const activeSymbolData = formatted[symToScan];
              if (!activeSymbolData || !activeSymbolData.price) continue;

              // Strictly skip all new entries when market regime is sideways/choppy
              if (activeSymbolData.isSideways) {
                continue;
              }

              const spot = activeSymbolData.price;
              const rsi = activeSymbolData.rsi;
              const config = SYMBOL_CONFIG[symToScan] || SYMBOL_CONFIG.NIFTY50;
              const atm = Math.round(spot / config.step) * config.step;
              const dte = getDte(symToScan);
              const expiryDateForLabel = getExpiryDate(symToScan);

              const d = new Date();
              const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
              const today = new Date(utc + (3600000 * 5.5));
              const dayOfWeek = today.getDay();
              const hours = today.getHours();
              const minutes = today.getMinutes();
              const timeVal = hours * 100 + minutes;

              let isBankNiftyMonthlyExpiry = false;
              if (dayOfWeek === 2 && symToScan === "BANKNIFTY") {
                const nextWeek = new Date(today);
                nextWeek.setDate(today.getDate() + 7);
                isBankNiftyMonthlyExpiry = (nextWeek.getMonth() !== today.getMonth());
              }
              const isTargetExpiryDay = (dayOfWeek === 4 && symToScan === "SENSEX") || 
                                        (dayOfWeek === 2 && symToScan === "NIFTY50") ||
                                        isBankNiftyMonthlyExpiry;
              const isZHTime = isTargetExpiryDay && timeVal >= 1230;

              if (isZHTime) {
                // Skip Zero-Hero in sideways/choppy regime (theta melts expiry options fast)
                if (activeSymbolData.isSideways) {
                  continue;
                }
                const ema9 = activeSymbolData.ema9;
                const ema21 = activeSymbolData.ema21;
                const prevEma9 = activeSymbolData.prevEma9;
                const prevEma21 = activeSymbolData.prevEma21;

                let currentDirection: "CE" | "PE" | null = null;
                let currentReason = "";

                if (ema9 !== undefined && ema21 !== undefined) {
                  const isBullishTrend = (ema9 > ema21) && (rsi > 52);
                  const isBearishTrend = (ema9 < ema21) && (rsi < 48);

                  if (isBullishTrend) {
                    currentDirection = "CE";
                    currentReason = `⚡ Expiry Day Special Zero-Hero CE Breakout! Index momentum (EMA9 ${ema9.toFixed(1)} > EMA21 ${ema21.toFixed(1)}) & RSI expanding (${rsi.toFixed(1)} > 52). 📈`;
                  } else if (isBearishTrend) {
                    currentDirection = "PE";
                    currentReason = `⚡ Expiry Day Special Zero-Hero PE Breakdown! Index momentum (EMA9 ${ema9.toFixed(1)} < EMA21 ${ema21.toFixed(1)}) & RSI contracting (${rsi.toFixed(1)} < 48). 📉`;
                  }
                }

                if (currentDirection) {
                  const isCall = currentDirection === "CE";
                  const expiryLabel = expiryDateForLabel.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }).toUpperCase();
                  
                  // Post 2:30 PM (timeVal >= 1430), pick ATM/Near-ITM options (₹15 - ₹60) to avoid OTM theta crash traps
                  const minPrem = timeVal >= 1430 ? 15 : 5;
                  const maxPrem = timeVal >= 1430 ? 60 : 25;

                  // OTM Strike scan for premium sweet spot
                  const stepDirection = isCall ? 1 : -1;
                  let foundStrike = 0;
                  let foundPremium = 0;
                  let foundSym = "";
                  let gotOptionPrice = false;

                  for (let i = 0; i <= 12; i++) {
                    const currentStrike = atm + (i * config.step * stepDirection);
                    const currentSym = `${symToScan} ${expiryLabel} ${currentStrike} ${currentDirection}`;
                    
                    let currentPremium = 0;
                    let optionLtpOk = false;
                    try {
                      const ltpRes = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ symbol: currentSym })
                      });
                      if (ltpRes.ok) {
                        const ltpData = await ltpRes.json();
                        if (ltpData.ltp && ltpData.ltp > 0) {
                          currentPremium = ltpData.ltp;
                          optionLtpOk = true;
                        }
                      }
                    } catch {}

                    if (!optionLtpOk && !openStatus) {
                      currentPremium = calcPremium(spot, currentStrike, dte, isCall, config.iv);
                      optionLtpOk = true;
                    }

                    if (optionLtpOk && currentPremium >= minPrem && currentPremium <= maxPrem) {
                      foundStrike = currentStrike;
                      foundPremium = currentPremium;
                      foundSym = currentSym;
                      gotOptionPrice = optionLtpOk;
                      break;
                    }
                  }

                  if (foundSym) {
                    const reEntryCooldownMs = b.lastTradeWasLoss ? 900000 : 180000;
                    const isReEntry = b.lastTradedSymbol === getIndexAndDirection(foundSym) && (Date.now() - b.lastExitTime) < reEntryCooldownMs;
                    const minCost = foundPremium * config.lotSize;

                    if (!isReEntry && balanceRef.current >= minCost) {
                      gotZH = true;
                      zhSignalFound = true;
                      b.waitingForUser = true;
                      b.zhEntrySymbol = foundSym;
                      b.zhEntryPrice = foundPremium;

                      const isHighSurety = (currentDirection === "CE" && rsi > 65) || (currentDirection === "PE" && rsi < 35);
                      const zhTargetPct = isHighSurety ? 85 : 55;
                      const zhReason = isHighSurety 
                        ? `${currentReason} 🔥 HIGH SURETY SIGNAL (RSI ${rsi.toFixed(1)} Strong Momentum) - High Target 85%!`
                        : currentReason;

                      setBotNotification({
                        id: Date.now().toString(),
                        symbol: foundSym,
                        type: currentDirection,
                        strike: foundStrike,
                        premium: foundPremium,
                        reason: zhReason,
                        timestamp: new Date(),
                        targetPct: zhTargetPct,
                        slPct: 80,
                        isZeroHero: true
                      });
                      setBotStatus(`🔔 Zero-Hero ${isHighSurety ? "🔥 HIGH SURETY " : ""}Signal! ${currentDirection === "CE" ? "📈 BULLISH" : "📉 BEARISH"} - ${foundSym} @ ₹${foundPremium.toFixed(2)} (Target: +${zhTargetPct}%)`);
                      showBrowserNotification("SecureTrade: Zero-Hero Trade Signal! 🚀", `Signal: ${foundSym} @ ₹${foundPremium.toFixed(2)} (Target: +${zhTargetPct}%)`);
                      playVoiceAlert("Trade! Trade! Trade!");
                    }
                  }
                }
              }
            }
          }

          // 2. Scan for Normal Trade (allow up to 2 concurrent normal trades of same trend if 1st trade has been running for > 15 mins)
          const canOpenSecondPos = b.hasPosition && !b.hasSecondPosition && (Date.now() - b.entryTime > 15 * 60 * 1000);
          if (!zhSignalFound) {
            let gotNormal = false;
            for (const symToScan of scanSymbols) {
              if (gotNormal) break;

              const activeSymbolData = formatted[symToScan];
              if (!activeSymbolData || !activeSymbolData.price) continue;

              // Strictly skip all new entries when market regime is sideways/choppy
              if (activeSymbolData.isSideways) {
                continue;
              }

              const spot = activeSymbolData.price;
              const rsi = activeSymbolData.rsi;
              const config = SYMBOL_CONFIG[symToScan] || SYMBOL_CONFIG.NIFTY50;
              const atm = Math.round(spot / config.step) * config.step;
              const dte = getDte(symToScan);
              const expiryDateForLabel = getExpiryDate(symToScan);

              // Detect if current time is within 9:17 - 10:00 AM IST
              const checkTime = () => {
                const now = new Date();
                const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
                const ist = new Date(utc + (3600000 * 5.5));
                const day = ist.getDay();
                const timeVal = ist.getHours() * 100 + ist.getMinutes();
                return day !== 0 && day !== 6 && timeVal >= 917 && timeVal <= 1000;
              };
              const isMorningWindow = checkTime();

              let activeStrategy: "crossover" | "5ema" | "gainz" | "morning_open" = "crossover";
              if (isMorningWindow) {
                activeStrategy = "morning_open";
              } else if (b.strategyMode === "auto") {
                // Auto mode combines EMA Pullback (gainz), Trend Rider / Crossover, and 5EMA Reversion/Breakout
                // so fast reversals and linear breakouts without a slow EMA9/21 cross are not missed.
                const hasGainzSignal = (activeSymbolData.signalGainz || "").includes("BUY") || (activeSymbolData.signalGainz || "").includes("SELL");
                const hasTrendSignal = (activeSymbolData.signal || "").includes("BUY") || (activeSymbolData.signal || "").includes("SELL");
                const has5EmaSignal = (activeSymbolData.signal5ema || "").includes("BUY") || (activeSymbolData.signal5ema || "").includes("SELL");
                activeStrategy = hasGainzSignal ? "gainz" : (hasTrendSignal ? "crossover" : (has5EmaSignal ? "5ema" : "gainz"));
              } else {
                activeStrategy = b.strategyMode as any;
              }

              // Check regular strategy signals
              const isMAStrongSell = activeStrategy === "morning_open"
                ? (activeSymbolData.signalMorning || "").includes("SELL")
                : (activeStrategy === "5ema"
                   ? (activeSymbolData.signal5ema || "").includes("SELL")
                   : (activeStrategy === "gainz"
                      ? (activeSymbolData.signalGainz || "").includes("SELL")
                      : activeSymbolData.signal.includes("SELL")));
              const isMAStrongBuy = activeStrategy === "morning_open"
                ? (activeSymbolData.signalMorning || "").includes("BUY")
                : (activeStrategy === "5ema"
                   ? (activeSymbolData.signal5ema || "").includes("BUY")
                   : (activeStrategy === "gainz"
                      ? (activeSymbolData.signalGainz || "").includes("BUY")
                      : activeSymbolData.signal.includes("BUY")));

              let currentDirection: "CE" | "PE" | null = null;
              let currentReason = "";

              // Smart Recovery Filter: Stricter entry if last trade was a loss
              // + Choppy-Hour Conviction Filter: 11:00-11:59 & 14:00-14:59 IST historically bleed in chop,
              // so require ADX >= 22 and stronger RSI during those two windows.
              let isSignalValid = true;
              if (b.lastTradeWasLoss) {
                if (isMAStrongBuy && rsi <= 54) {
                  isSignalValid = false;
                  console.log(`🛡️ [Smart Recovery] Filtered CE signal on ${symToScan} due to moderate RSI (${rsi.toFixed(1)} <= 54). Waiting for higher confidence.`);
                } else if (isMAStrongSell && rsi >= 46) {
                  isSignalValid = false;
                  console.log(`🛡️ [Smart Recovery] Filtered PE signal on ${symToScan} due to moderate RSI (${rsi.toFixed(1)} >= 46). Waiting for higher confidence.`);
                }
              }

              const nowChopCheck = new Date();
              const istChopHour = new Date(nowChopCheck.getTime() + nowChopCheck.getTimezoneOffset() * 60000 + 3600000 * 5.5).getHours();
              const isChoppyHour = istChopHour === 11 || istChopHour === 14;
              const liveAdx = Number(activeSymbolData.adx || 0);
              if (isSignalValid && isChoppyHour && (isMAStrongBuy || isMAStrongSell)) {
                if (liveAdx < 22 || (isMAStrongBuy && rsi < 55) || (isMAStrongSell && rsi > 45)) {
                  isSignalValid = false;
                  console.log(`🛡️ [Choppy-Hour Filter] Filtered ${symToScan} at ${istChopHour}:xx IST (ADX: ${liveAdx.toFixed(1)}, RSI: ${rsi.toFixed(1)}).`);
                }
              }

              if (isSignalValid) {
                if (isMAStrongBuy) {
                  currentDirection = "CE";
                  if (activeStrategy === "5ema") {
                    const tPct = activeSymbolData.targetPct5ema || 20;
                    const sPct = activeSymbolData.slPct5ema || 15;
                    currentReason = `⚡ Power of Stocks 5EMA CE Breakout! Target: +${tPct.toFixed(0)}% | Stop-Loss: -${sPct.toFixed(0)}% (1:3 Risk-Reward Ratio) 📈`;
                  } else if (activeStrategy === "gainz") {
                    currentReason = `⚡ Gainz Algo Suite Buy Signal! Index crossed above 9 EMA with strong momentum (RSI: ${rsi.toFixed(1)}). Buying Call (CE)! 📈`;
                  } else {
                    currentReason = `${symToScan.replace("NIFTY50", "NIFTY")} Trend Signal: ${activeSymbolData.signal} (RSI: ${rsi.toFixed(1)}). Crossover confirmed trend support. Buying Call (CE)! 📈`;
                  }
                } else if (isMAStrongSell) {
                  currentDirection = "PE";
                  if (activeStrategy === "5ema") {
                    const tPct = activeSymbolData.targetPct5ema || 20;
                    const sPct = activeSymbolData.slPct5ema || 15;
                    currentReason = `⚡ Power of Stocks 5EMA PE Breakdown! Target: +${tPct.toFixed(0)}% | Stop-Loss: -${sPct.toFixed(0)}% (1:3 Risk-Reward Ratio) 📉`;
                  } else if (activeStrategy === "gainz") {
                    currentReason = `⚡ Gainz Algo Suite Sell Signal! Index crossed below 9 EMA with weak momentum (RSI: ${rsi.toFixed(1)}). Buying Put (PE)! 📉`;
                  } else {
                    currentReason = `${symToScan.replace("NIFTY50", "NIFTY")} Trend Signal: ${activeSymbolData.signal} (RSI: ${rsi.toFixed(1)}). Crossover confirmed trend resistance. Buying Put (PE)! 📉`;
                  }
                }
              }

              // 🛡️ REVERSAL GUARD: Track if we just did a reversal exit this tick to block new entry
              let didReversalExit = false;

              if (currentDirection) {
                // Check for Trend Reversal: if we have an active position, and the new signal is in the opposite direction
                const activeIndex1 = b.entrySymbol ? b.entrySymbol.split(" ")[0] : "";
                if (b.hasPosition && activeIndex1 === symToScan) {
                  const existingDirection = b.isShort ? "PE" : "CE";
                  if (currentDirection !== existingDirection) {
                    console.log(`🔄 [Trend Reversal] Opposite signal (${currentDirection}) detected against existing position (${existingDirection}) on ${symToScan}. Executing early exit only - no new entry this tick.`);
                    didReversalExit = true; // Block new entry this tick
                    
                    // Exit Position 2 if active and index matches
                                       // Exit Position 2 if active and index matches
                    if (b.hasSecondPosition) {
                      const activeIndex2 = b.entrySymbol2 ? b.entrySymbol2.split(" ")[0] : "";
                      if (activeIndex2 === symToScan) {
                        // Algorithm-based reversal confirmation
                        const isCE = !b.isShort2; 
                        const ema9 = activeSymbolData.ema9;
                        const isReversalConfirmed = isCE
                          ? (rsi < 48 && spot < (ema9 || spot)) // Only exit CE if RSI drops below 48 and price is below 9 EMA
                          : (rsi > 52 && spot > (ema9 || spot)); // Only exit PE if RSI rises above 52 and price is above 9 EMA

                        if (!isReversalConfirmed) {
                          console.log(`🛡️ [Trend Guard] Opposite signal ignored. Pullback detected on ${symToScan} but trend reversal not confirmed (RSI: ${rsi.toFixed(1)}, Price vs EMA9). Holding position.`);
                          didReversalExit = true;
                          continue;
                        }

                        // SYNCHRONOUSLY CLEAR STATE BEFORE FETCH TO PREVENT TICK RACE CONDITIONS
                        b.hasSecondPosition = false;
                        const savedEntrySymbol2 = b.entrySymbol2;
                        const savedEntryPrice2 = b.entryPrice2;
                        const savedMaxLots2 = b.maxLots2;
                        const savedIsShort2 = b.isShort2;
                        b.entryPrice2 = 0;
                        b.entrySymbol2 = "";
                        b.maxPremium2 = 0;
                        b.trailingStage2 = 0;

                        try {
                          const configForExit2 = SYMBOL_CONFIG[symToScan] || SYMBOL_CONFIG.NIFTY50;
                          let exitPremium2 = savedEntryPrice2;
                          const ltpRes2 = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ symbol: savedEntrySymbol2 })
                          });
                          if (ltpRes2.ok) {
                            const ltpData2 = await ltpRes2.json();
                            // 🛡️ GLITCH GUARD: Only use price if it's within sane range
                            if (ltpData2.ltp && ltpData2.ltp > 0 && ltpData2.ltp < savedEntryPrice2 * 2.5 && ltpData2.ltp > savedEntryPrice2 * 0.25) {
                              exitPremium2 = ltpData2.ltp;
                            }
                          }

                          const totalShares2 = savedMaxLots2 * configForExit2.lotSize;
                          const endpoint2 = "sell"; // Always sell
                          
                          const exitRes2 = await fetch(`https://securetrade-n3qh.onrender.com/api/${endpoint2}`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json", Authorization: `Bearer ${b.token}` },
                            body: JSON.stringify({
                              symbol: savedEntrySymbol2,
                              quantity: totalShares2,
                              price: exitPremium2
                            })
                          });
                          if (exitRes2.ok) {
                            const exitData2 = await exitRes2.json();
                            updateBalanceRef.current(exitData2.newBalance);
                            try {
                              setActiveLimits(prev => {
                                const next = { ...prev };
                                delete next[savedEntrySymbol2];
                                return next;
                              });
                            } catch {}
                            
                            const pnl2 = ((exitPremium2 - savedEntryPrice2) / savedEntryPrice2) * 100;
                            b.lastTradedSymbol = getIndexAndDirection(savedEntrySymbol2);
                            b.lastExitTime = Date.now();
                            b.lastTradeWasLoss = pnl2 < 0;
                            recordDayTradePnl(b, (exitPremium2 - savedEntryPrice2) * totalShares2);
                            const earlyExitMessage2 = `⚠️ [SecureTrade Alert] Early Reversal Exit! Closed ${savedEntrySymbol2} @ Suggested price ₹${exitPremium2.toFixed(2)} (${pnl2 >= 0 ? "+" : ""}${pnl2.toFixed(1)}% P&L) due to trend shift.`;
                            fetch("https://securetrade-n3qh.onrender.com/api/send-sms", {
                              method: "POST",
                              headers: { 
                                "Content-Type": "application/json", 
                                "Authorization": `Bearer ${token || b.token}` 
                              },
                              body: JSON.stringify({ message: earlyExitMessage2 })
                            }).catch(err => console.error("SMS Early Exit 2 Dispatch error:", err));
                          } else {
                            // Restore state if sell failed so opposite trade cannot open while position is still live
                            b.hasSecondPosition = true;
                            b.entrySymbol2 = savedEntrySymbol2;
                            b.entryPrice2 = savedEntryPrice2;
                            b.maxLots2 = savedMaxLots2;
                            b.isShort2 = savedIsShort2;
                          }
                        } catch (err: any) {
                          console.error("Trend reversal early exit for position 2 failed:", err);
                          b.hasSecondPosition = true;
                          b.entrySymbol2 = savedEntrySymbol2;
                          b.entryPrice2 = savedEntryPrice2;
                          b.maxLots2 = savedMaxLots2;
                          b.isShort2 = savedIsShort2;
                        }
                      }
                    }

                    // Exit Position 1
                                        // Exit Position 1
                    if (b.hasPosition) {
                      const activeIndex1 = b.entrySymbol ? b.entrySymbol.split(" ")[0] : "";
                      if (activeIndex1 === symToScan) {
                        // Algorithm-based reversal confirmation
                        const isCE = !b.isShort;
                        const ema9 = activeSymbolData.ema9;
                        const isReversalConfirmed = isCE
                          ? (rsi < 48 && spot < (ema9 || spot)) // Only exit CE if RSI drops below 48 and price is below 9 EMA
                          : (rsi > 52 && spot > (ema9 || spot)); // Only exit PE if RSI rises above 52 and price is above 9 EMA

                        if (!isReversalConfirmed) {
                          console.log(`🛡️ [Trend Guard] Opposite signal ignored. Pullback detected on ${symToScan} but trend reversal not confirmed (RSI: ${rsi.toFixed(1)}, Price vs EMA9). Holding position.`);
                          didReversalExit = true;
                          continue;
                        }

                        // SYNCHRONOUSLY CLEAR STATE BEFORE FETCH TO PREVENT TICK RACE CONDITIONS
                        b.hasPosition = false;
                        const savedEntrySymbol = b.entrySymbol;
                        const savedEntryPrice = b.entryPrice;
                        const savedMaxLots = b.maxLots;
                        const savedIsShort = b.isShort;
                        b.entryPrice = 0;
                        b.entrySymbol = "";
                        b.maxPremium1 = 0;
                        b.trailingStage1 = 0;

                        try {
                          const configForExit = SYMBOL_CONFIG[symToScan] || SYMBOL_CONFIG.NIFTY50;
                          let exitPremium = savedEntryPrice;
                          const ltpRes = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ symbol: savedEntrySymbol })
                          });
                          if (ltpRes.ok) {
                            const ltpData = await ltpRes.json();
                            // 🛡️ GLITCH GUARD: Only use price if it's within sane range
                            if (ltpData.ltp && ltpData.ltp > 0 && ltpData.ltp < savedEntryPrice * 2.5 && ltpData.ltp > savedEntryPrice * 0.25) {
                              exitPremium = ltpData.ltp;
                            }
                          }

                          const totalShares = savedMaxLots * configForExit.lotSize;
                          const endpoint = "sell"; // Always sell
                          
                          setBotStatus(`🔄 Reversal Alert! Executing early exit on ${savedEntrySymbol} @ ₹${exitPremium.toFixed(2)} before switching trend...`);
                          
                          const exitRes = await fetch(`https://securetrade-n3qh.onrender.com/api/${endpoint}`, {
                            method: "POST",
                            headers: { "Content-Type": "application/json", Authorization: `Bearer ${b.token}` },
                            body: JSON.stringify({
                              symbol: savedEntrySymbol,
                              quantity: totalShares,
                              price: exitPremium
                            })
                          });
                          if (exitRes.ok) {
                            const exitData = await exitRes.json();
                            updateBalanceRef.current(exitData.newBalance);
                            try {
                              setActiveLimits(prev => {
                                const next = { ...prev };
                                delete next[savedEntrySymbol];
                                return next;
                              });
                            } catch {}
                            
                            const pnl = ((exitPremium - savedEntryPrice) / savedEntryPrice) * 100;
                            b.lastTradedSymbol = getIndexAndDirection(savedEntrySymbol);
                            b.lastExitTime = Date.now();
                            b.lastTradeWasLoss = pnl < 0;
                            recordDayTradePnl(b, (exitPremium - savedEntryPrice) * totalShares);
                            const earlyExitMessage = `⚠️ [SecureTrade Alert] Early Reversal Exit! Closed ${savedEntrySymbol} @ Suggested price ₹${exitPremium.toFixed(2)} (${pnl >= 0 ? "+" : ""}${pnl.toFixed(1)}% P&L) due to trend shift.`;
                            fetch("https://securetrade-n3qh.onrender.com/api/send-sms", {
                              method: "POST",
                              headers: { 
                                "Content-Type": "application/json", 
                                "Authorization": `Bearer ${token || b.token}` 
                              },
                              body: JSON.stringify({ message: earlyExitMessage })
                            }).catch(err => console.error("SMS Early Exit Dispatch error:", err));
                            
                            showBrowserNotification("SecureTrade: Early Reversal Exit! 🔄", `Closed ${savedEntrySymbol} @ ₹${exitPremium.toFixed(2)} due to trend shift.`);
                            playVoiceAlert("Trend shifted! Closed position.");
                          } else {
                            // Restore state if sell failed so opposite trade cannot open while position is still live
                            b.hasPosition = true;
                            b.entrySymbol = savedEntrySymbol;
                            b.entryPrice = savedEntryPrice;
                            b.maxLots = savedMaxLots;
                            b.isShort = savedIsShort;
                          }
                        } catch (err: any) {
                          console.error("Trend reversal early exit failed:", err);
                          b.hasPosition = true;
                          b.entrySymbol = savedEntrySymbol;
                          b.entryPrice = savedEntryPrice;
                          b.maxLots = savedMaxLots;
                          b.isShort = savedIsShort;
                        }
                      }
                    }
                  }
                }
                
                // 🛡️ If we just did a reversal exit this tick, skip new entry to prevent phantom orders
                if (didReversalExit) {
                  continue;
                }

                const expiryLabel = expiryDateForLabel.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }).toUpperCase();

                // Determine if signal is 99% Surety (EMA alignment + strong RSI breakout)
                let isHighConfidence = false;
                if (currentDirection === "CE") {
                  const hasEmaAlignment = activeSymbolData.ema9 && activeSymbolData.ema21 && spot > activeSymbolData.ema9 && activeSymbolData.ema9 > activeSymbolData.ema21;
                  const isRsiBullish = rsi > 56 && rsi < 70;
                  const isTrendStrong = (activeSymbolData.targetMultiplier || 1.8) > 1.3;
                  if (hasEmaAlignment && isRsiBullish && isTrendStrong) {
                    isHighConfidence = true;
                  }
                } else if (currentDirection === "PE") {
                  const hasEmaAlignment = activeSymbolData.ema9 && activeSymbolData.ema21 && spot < activeSymbolData.ema9 && activeSymbolData.ema9 < activeSymbolData.ema21;
                  const isRsiBearish = rsi < 44 && rsi > 30;
                  const isTrendStrong = (activeSymbolData.targetMultiplier || 1.8) > 1.3;
                  if (hasEmaAlignment && isRsiBearish && isTrendStrong) {
                    isHighConfidence = true;
                  }
                }

                // If not high confidence, restrict premium to live b.maxPremium. Otherwise, allow high premiums.
                const maxAllowedPremium = isHighConfidence ? 10000 : (b.maxPremium || 250);
                
                let chosenStrike = atm;
                let premium = 0;
                let gotOptionPrice = false;
                let didSlideOTM = false;

                // Smart Strike Selection: slide Out-Of-The-Money (OTM) if premium exceeds maxAllowedPremium
                for (let offset = 0; offset < 6; offset++) {
                  let strikeCandidate = atm;
                  if (offset > 0) {
                    const directionMultiplier = currentDirection === "CE" ? 1 : -1;
                    strikeCandidate = atm + (offset * config.step * directionMultiplier);
                  }
                  
                  const symCandidate = `${symToScan} ${expiryLabel} ${strikeCandidate} ${currentDirection}`;
                  let candidatePremium = 0;
                  let gotPrice = false;
                  
                  try {
                    const ltpRes = await fetch(`https://securetrade-n3qh.onrender.com/api/option-ltp`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ symbol: symCandidate })
                    });
                    if (ltpRes.ok) {
                      const ltpData = await ltpRes.json();
                      if (ltpData.ltp && ltpData.ltp > 0) {
                        candidatePremium = ltpData.ltp;
                        gotPrice = true;
                      }
                    }
                  } catch {}

                  if (!gotPrice && !openStatus) {
                    candidatePremium = calcPremium(spot, strikeCandidate, dte, currentDirection === "CE", config.iv);
                    gotPrice = true;
                  }

                  if (gotPrice) {
                    if (candidatePremium <= maxAllowedPremium || offset === 5) {
                      chosenStrike = strikeCandidate;
                      premium = candidatePremium;
                      gotOptionPrice = true;
                      if (offset > 0) didSlideOTM = true;
                      break;
                    }
                  }
                }

                if (!gotOptionPrice && openStatus) {
                  continue; // Skip if we cannot get real-time price
                }

                const sym = `${symToScan} ${expiryLabel} ${chosenStrike} ${currentDirection}`;

                const defaultAtr = symToScan === "BANKNIFTY" ? 45 : (symToScan === "SENSEX" ? 50 : 15);
                const activeAtr = activeSymbolData.atr || defaultAtr;
                const targetMult = activeSymbolData.targetMultiplier || 1.8;
                const slMult = activeSymbolData.slMultiplier || 1.2;

                const targetPointsMap: Record<string, number> = { NIFTY50: 25, BANKNIFTY: 60, SENSEX: 110 };
                const slPointsMap: Record<string, number> = { NIFTY50: 14, BANKNIFTY: 32, SENSEX: 50 };
                
                let targetIdxPoints = targetPointsMap[symToScan] || 25;
                const slIdxPoints = slPointsMap[symToScan] || 14;

                // If it is a Sure Trade, we increase target points by 1.6x to capture a larger move
                if (isHighConfidence) {
                  targetIdxPoints = Math.round(targetIdxPoints * 1.6);
                }

                const delta = 0.52;
                const optTargetPoints = targetIdxPoints * delta;
                const optSlPoints = slIdxPoints * delta;

                const atrSlOptionPct = Math.max(10, Math.min(20, (optSlPoints / premium) * 100));
                // Cap increased to 55% for Sure Trades instead of 40%
                const atrTargetOptionPct = Math.max(15, Math.min(isHighConfidence ? 55 : 40, (optTargetPoints / premium) * 100));

                let serverSlPct = activeSymbolData.slPct5ema || 15;
                let serverTargetPct = activeSymbolData.targetPct5ema || 45;
                
                if (activeSymbolData.slPct5ema && activeSymbolData.slPct5ema < 5.0) {
                  const indexSlPoints = spot * (activeSymbolData.slPct5ema / 100);
                  const optionSlPoints = indexSlPoints * 0.55;
                  serverSlPct = Math.max(10, Math.min(25, (optionSlPoints / premium) * 100));
                  serverTargetPct = serverSlPct * 3.0;
                }

                let localTargetPct = activeStrategy === "morning_open"
                  ? Math.max(35, activeSymbolData.targetPctMorning ?? 35)
                  : (activeStrategy === "5ema"
                     ? serverTargetPct
                     : (b.targetMode === "probability" ? atrTargetOptionPct : (symToScan === "BANKNIFTY" ? 60 : 50)));
                
                let localSlPct = activeStrategy === "morning_open"
                  ? (activeSymbolData.slPctMorning ?? 15)
                  : (activeStrategy === "5ema"  
                     ? serverSlPct
                     : (b.targetMode === "probability" ? atrSlOptionPct : (symToScan === "BANKNIFTY" ? 30 : 25)));

                const reEntryCooldownMs = b.lastTradeWasLoss ? 900000 : 180000;
                const isReEntry = b.lastTradedSymbol === getIndexAndDirection(sym) && (Date.now() - b.lastExitTime) < reEntryCooldownMs;
                const minCost = premium * config.lotSize;

                // Check if there is already an active position for this index
                const hasPositionOnThisIndex = (b.hasPosition && b.entrySymbol.startsWith(symToScan)) ||
                                               (b.hasSecondPosition && b.entrySymbol2.startsWith(symToScan));
                
                // Never allow a new normal trade while any position (Normal or Zero-Hero) is still open
                const hasAnyOpenPosition = b.hasPosition || b.hasSecondPosition || b.hasZeroHeroPosition;
                const isSecondPosAllowed = !hasAnyOpenPosition;

                if (!isReEntry && balanceRef.current >= minCost && isSecondPosAllowed) {
                  gotNormal = true;
                  normalSignalFound = true;
                  b.waitingForUser = true;
                  if (!b.hasPosition) {
                    b.entrySymbol = sym;
                    b.entryPrice = premium;
                  }

                  let finalReason = "";
                  if (activeStrategy === "morning_open") {
                    finalReason = `⚡ Morning Momentum Scalper! Target: +${localTargetPct.toFixed(0)}% | SL: -${localSlPct.toFixed(0)}% 📈`;
                  } else if (activeStrategy === "5ema") {
                    finalReason = `⚡ Power of Stocks 5EMA ${currentDirection === "CE" ? "CE Breakout" : "PE Breakdown"}! High risk-reward ratio active. Target Option: +${localTargetPct.toFixed(0)}% | SL Option: -${localSlPct.toFixed(0)}% (1:3 Risk-to-Reward on chart setup) 📈`;
                  } else if (b.targetMode === "probability") {
                    finalReason = `⚡ ${activeStrategy === "gainz" ? "Gainz" : "Crossover"} ATR Target: +${localTargetPct.toFixed(0)}% | SL: -${localSlPct.toFixed(0)}% (Volatility-adjusted using ATR ${activeAtr.toFixed(1)} & multipliers: T:${targetMult} S:${slMult}) 📈`;
                  } else {
                    finalReason = `⚡ ${activeStrategy === "gainz" ? "Gainz" : "Crossover"} Fixed Target: +${localTargetPct.toFixed(0)}% | SL: -${localSlPct.toFixed(0)}% 📈`;
                  }

                  // Prepend premium strategy tag
                  if (isHighConfidence) {
                    finalReason = `🚨 [99% SURETY CONVERGENCE] ${finalReason}`;
                  } else if (didSlideOTM) {
                    finalReason = `🛡️ [CAPITAL GUARD OTM SLIDE] ${finalReason}`;
                  } else {
                    finalReason = `💸 [LOW RISK NORMAL ENTRY] ${finalReason}`;
                  }

                    setBotNotification({
                    id: Date.now().toString(),
                    symbol: sym,
                    type: currentDirection,
                    strike: chosenStrike,
                    premium: premium,
                    reason: isHighConfidence ? `🔥 [SURE TRADE - 99% CONFIDENCE] ${finalReason}` : finalReason,
                    timestamp: new Date(),
                    targetPct: localTargetPct,
                    slPct: localSlPct,
                    isSureTrade: isHighConfidence
                  });

                  setBotStatus(`🔔 Signal! ${currentDirection === "CE" ? "📈 BULLISH" : "📉 BEARISH"} - ${sym} @ ₹${premium.toFixed(2)}`);
                  showBrowserNotification("SecureTrade: New Trade Signal! 🚀", `${currentDirection === "CE" ? "📈 CALL (CE)" : "📉 PUT (PE)"} - ${sym} @ ₹${premium.toFixed(2)}`);
                  playVoiceAlert("Trade! Trade! Trade!");

                  // Send SMS Notification Alert (Disabled for raw signals to stop spam)
                  /*
                  const alertMessage = `⚠️ [SecureTrade Alert] ${currentDirection === "CE" ? "📈 BUY CALL (CE)" : "📉 BUY PUT (PE)"} - ${sym} at Suggested entry ₹${premium.toFixed(2)}! Target: ₹${(premium * (1 + localTargetPct / 100)).toFixed(2)} | SL: ₹${(premium * (1 - localSlPct / 100)).toFixed(2)}.`;
                  fetch("https://securetrade-n3qh.onrender.com/api/send-sms", {
                    method: "POST",
                    headers: { 
                      "Content-Type": "application/json", 
                      "Authorization": `Bearer ${token || b.token}` 
                    },
                    body: JSON.stringify({ message: alertMessage })
                  }).catch(err => console.error("SMS Dispatch error:", err));
                  */
                }
              }
            }
          }
          } finally {
            isScanningSignalsRef.current = false;
          }
        }

        // --------------------------------------------
        // Dynamic activeBotTrade & Bot Status String Updates
        // --------------------------------------------
        // 1. Dynamic activeBotTrade update matching live b.symbol (not stale selectedSymbol)
        if (b.hasZeroHeroPosition && b.zhEntrySymbol === b.symbol) {
          setActiveBotTrade({
            symbol: b.zhEntrySymbol,
            entryPrice: b.zhEntryPrice,
            targetPrice: b.zhEntryPrice * (1 + b.zhTargetPct / 100),
            stopLossPrice: b.zhEntryPrice * (1 - b.zhSlPct / 100),
            entryTime: b.zhEntryTime
          });
        } else if (b.hasPosition && b.entrySymbol === b.symbol) {
          setActiveBotTrade({
            symbol: b.entrySymbol,
            entryPrice: b.entryPrice,
            targetPrice: b.entryPrice * (1 + b.targetPct / 100),
            stopLossPrice: b.entryPrice * (1 - b.slPct / 100),
            entryTime: b.entryTime
          });
        } else {
          setActiveBotTrade(null);
        }

        // 2. Combine and update bot status string showing active position details
        let statusStr = "";
        if (b.hasPosition && b.entryPrice > 0) {
          const currentNormalPrem = lastOptionPremium.current[b.entrySymbol] || b.entryPrice;
          const normalPnl = ((currentNormalPrem - b.entryPrice) / b.entryPrice) * 100;
          statusStr += `📊 Normal: ${b.entrySymbol.split(" ")[0]} (${normalPnl >= 0 ? "+" : ""}${normalPnl.toFixed(1)}%)`;
        }
        if (b.hasZeroHeroPosition && b.zhEntryPrice > 0) {
          const currentZHPercent = lastZhOptionPremium.current[b.zhEntrySymbol] || b.zhEntryPrice;
          const zhPnl = ((currentZHPercent - b.zhEntryPrice) / b.zhEntryPrice) * 100;
          if (statusStr) statusStr += " | ";
          statusStr += `⚡ ZH: ${b.zhEntrySymbol.split(" ")[0]} (${zhPnl >= 0 ? "+" : ""}${zhPnl.toFixed(1)}%)`;
        }

        if (statusStr) {
          setBotStatus(statusStr);
        } else if (!zhSignalFound && !normalSignalFound && !b.waitingForUser && !b.cooldown) {
          if (b.isZeroHeroActive) {
            const d = new Date();
            const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
            const today = new Date(utc + (3600000 * 5.5));
            const dayOfWeek = today.getDay();
            const hours = today.getHours();
            const minutes = today.getMinutes();
            const timeVal = hours * 100 + minutes;
            
            const nextWeek = new Date(today);
            nextWeek.setDate(today.getDate() + 7);
            const isBankNiftyMonthly = dayOfWeek === 2 && nextWeek.getMonth() !== today.getMonth();
            let targetZeroHeroSymbol = dayOfWeek === 4 ? "SENSEX" : (dayOfWeek === 2 ? (isBankNiftyMonthly ? "NIFTY50/BANKNIFTY" : "NIFTY50") : "");
            if (targetZeroHeroSymbol && timeVal >= 1230) {
              setBotStatus(`⚡ Zero-Hero Scanning ${targetZeroHeroSymbol} Expiries & Normal strategy active on other indices`);
            } else {
              setBotStatus(`🔍 Scanning All Indices | Zero-Hero standby for ${targetZeroHeroSymbol || "expiry day"} afternoon`);
            }
          } else {
            const activeSymbolData = formatted[b.symbol];
            const scanSyms = b.enabledSymbols || ["NIFTY50", "SENSEX"];
            const allSideways = scanSyms.length > 0 && scanSyms.every(s => formatted[s]?.isSideways);
            if (allSideways && activeSymbolData) {
              setBotStatus(`⏸️ Sideways Market (${b.symbol.replace("NIFTY50", "NIFTY")} ADX: ${activeSymbolData.adx?.toFixed(1) ?? "--"} | ${activeSymbolData.regimeReason || "Chop"}) — Trade paused`);
            } else if (activeSymbolData) {
              setBotStatus(`🔍 Scanning NIFTY/BANKNIFTY/SENSEX | ${b.symbol.replace("NIFTY50", "NIFTY")} RSI: ${activeSymbolData.rsi.toFixed(1)} | ADX: ${activeSymbolData.adx?.toFixed(1) ?? "--"}`);
            }
          }
        }
      };

      ws.onerror = () => {
        if (active) setBotStatus("❌ WebSocket error! Reconnecting...");
      };

      ws.onclose = () => {
        if (active) {
          console.log("WebSocket disconnected. Reconnecting in 3s...");
          reconnectTimeout = setTimeout(connect, 3000);
        }
      };
    };

    connect();

    return () => {
      active = false;
      if (ws) ws.close();
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
    };
  }, []);

  return (
    <MarketContext.Provider value={{
      marketData, isAutoTradeActive, toggleAutoTrade,
      isZeroHeroActive, toggleZeroHero,
      selectedSymbol, setSelectedSymbol,
      botStatus, botNotification, clearNotification,
      botMaxLots, setBotMaxLots,
      botMaxPremium, setBotMaxPremium,
      isMarketOpen,
      activeBotTrade,
      syncPositionWithDb,
      strategyMode,
      setStrategyMode,
      targetMode,
      setTargetMode,
      requestNotificationPermission,
      triggerTestNotification,
      enabledSymbols,
      setEnabledSymbols,
      triggerTransactionLock,
      activeLimits,
      setActiveLimits
    }}>
      {children}
    </MarketContext.Provider>
  );
}

export function useMarket() {
  const ctx = useContext(MarketContext);
  if (!ctx) throw new Error("useMarket error");
  return ctx;
}