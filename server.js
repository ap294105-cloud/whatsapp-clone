require("dotenv").config();
const express = require("express");
const http = require("http");
const socketIo = require("socket.io");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const twilio = require("twilio");

// Initialize Twilio client conditionally if credentials exist
let twilioClient = null;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
}

// Security dependencies
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const hpp = require("hpp");

const PORT = process.env.PORT || 3000;

function getAllowedOrigins() {
  const defaults = [
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    `http://10.0.2.2:${PORT}`,
    "http://10.0.2.2:3000",
    "file://"
  ];
  const extra = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  return [...new Set([...defaults, ...extra])];
}

function corsOriginValidator(origin, callback) {
  // Allow same-origin / non-browser requests and Android WebView file:// ("null") origins
  if (!origin || origin === "null") {
    return callback(null, true);
  }
  const allowed = getAllowedOrigins();
  if (allowed.includes(origin)) {
    return callback(null, true);
  }
  return callback(new Error("Origin not allowed by CORS policy"));
}

const app = reportExpressSetup();
const server = http.createServer(app);

// Layer 11: CORS constraints for Socket.io connections
const io = socketIo(server, {
  cors: {
    origin: corsOriginValidator,
    methods: ["GET", "POST"]
  }
});

// Setup directories for persistent data
const DATA_DIR = path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR);
}

const MESSAGES_FILE = path.join(DATA_DIR, "messages.json");
const STATUSES_FILE = path.join(DATA_DIR, "statuses.json");
const CALLS_FILE = path.join(DATA_DIR, "calls.json");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const GROUPS_FILE = path.join(DATA_DIR, "groups.json");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");

// Active OTP records map (phoneNumber -> {code, expiry})
let activeOTPs = {};

// Bot Profiles Data
const BOTS = [
  { id: "bot-alice", name: "Alice 💻 (Dev Friend)", avatar: "https://api.dicebear.com/7.x/adventurer/svg?seed=Alice", phone: "+1 (555) 349-2041", bio: "Main branch contains bugs. Proceed with caution. 🚀", status: "online", isBot: true },
  { id: "bot-bob", name: "Bob 💼 (Project Lead)", avatar: "https://api.dicebear.com/7.x/adventurer/svg?seed=Bob", phone: "+1 (555) 892-4410", bio: "In meetings all day. Email if urgent.", status: "offline", isBot: true },
  { id: "bot-charlie", name: "Charlie Grandma ❤️", avatar: "https://api.dicebear.com/7.x/adventurer/svg?seed=Charlie", phone: "+1 (555) 438-1992", bio: "Baking cookies today! 👵🍪", status: "online", isBot: true },
  { id: "bot-david", name: "Coach David 🏋️‍♂️", avatar: "https://api.dicebear.com/7.x/adventurer/svg?seed=David", phone: "+1 (555) 723-5591", bio: "Eat, sleep, lift, repeat. 💪 No excuses!", status: "online", isBot: true },
  { id: "bot-eva", name: "Eva ✈️ (Travel Vlog)", avatar: "https://api.dicebear.com/7.x/adventurer/svg?seed=Eva", phone: "+1 (555) 234-9008", bio: "Currently exploring Tokyo! 🇯🇵🗼", status: "online", isBot: true }
];

function reportExpressSetup() {
  const serverApp = reportExpressSetupCore();

  const trustProxyRaw = process.env.TRUST_PROXY;
  if (trustProxyRaw !== undefined && trustProxyRaw !== "" && trustProxyRaw !== "false" && trustProxyRaw !== "0") {
    const hops = Number(trustProxyRaw);
    serverApp.set("trust proxy", Number.isInteger(hops) && hops > 0 ? hops : 1);
  } else if (process.env.NODE_ENV === "production" && trustProxyRaw !== "false" && trustProxyRaw !== "0") {
    serverApp.set("trust proxy", 1);
  }
  
  // Layer 8: Disable Express fingerprinting header
  serverApp.disable("x-powered-by");
  
  // Layer 1 & 2 & 9: Secure headers with Helmet + Custom Content Security Policy
  const cspConnectSrc = [
    "'self'",
    "ws:",
    "wss:",
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
    ...getAllowedOrigins().filter(o => o.startsWith("http")),
    "https://www.gstatic.com",
    "https://identitytoolkit.googleapis.com"
  ];
  serverApp.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", "https://www.gstatic.com", "https://api.dicebear.com"],
          styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
          imgSrc: ["'self'", "data:", "https://api.dicebear.com", "https://images.unsplash.com", "https://www.gstatic.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          connectSrc: [...new Set(cspConnectSrc)],
          frameSrc: ["'self'", "https://*.firebaseapp.com"],
          objectSrc: ["'none'"],
          upgradeInsecureRequests: process.env.NODE_ENV === "production" ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
    })
  );

  // Layer 3: CORS Restriction
  serverApp.use(cors({
    origin: corsOriginValidator,
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Reset-Token"]
  }));

  // Layer 7: Parameter Pollution Protection
  serverApp.use(hpp());

  // Layer 10: Limit POST payload body size to prevent memory DoS
  serverApp.use(express.json({ limit: "100kb" }));
  serverApp.use(express.urlencoded({ extended: true, limit: "100kb" }));

  // Layer 4 & 5: REST API General Rate Limiter (Max 100 requests per 15 minutes per IP)
  const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    message: { error: "Too many requests from this IP, please try again after 15 minutes." },
    standardHeaders: true,
    legacyHeaders: false
  });
  serverApp.use("/api/", apiLimiter);

  serverApp.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "demo.html"));
  });

  // Layer 20: Prevent directory listing / traversal
  serverApp.use((req, res, next) => {
    if (req.path.endsWith("/") && req.path !== "/") {
      return res.status(403).json({ error: "Access denied. Directory listing disabled." });
    }
    next();
  }, express.static(path.join(__dirname, "public")));

  return serverApp;
}

function reportExpressSetupCore() {
  return express();
}

// Input XSS Sanitizer Helper (Layer 6 & 16)
function sanitizeHTMLInput(str) {
  if (typeof str !== "string") return "";
  return str.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isSafeId(val, maxLen = 64) {
  return typeof val === "string" && val.length > 0 && val.length <= maxLen && /^[a-zA-Z0-9_-]+$/.test(val);
}

function sanitizeAvatarUrl(url, fallback = "") {
  if (typeof url !== "string") return fallback;
  const trimmed = url.trim();
  if (!trimmed) return fallback;
  const isHttp = /^https?:\/\/[^\s<>"']+$/i.test(trimmed) && trimmed.length <= 512;
  const isDataImg = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=]+$/i.test(trimmed) && trimmed.length <= 1024 * 1024;
  return (isHttp || isDataImg) ? trimmed : fallback;
}

function normalizePrivacySettings(privacy) {
  const allowedVisibility = new Set(["everyone", "contacts", "nobody"]);
  const allowedDisappearing = new Set(["off", "24h", "7d", "90d"]);
  const src = isPlainObject(privacy) ? privacy : {};
  return {
    lastSeen: allowedVisibility.has(src.lastSeen) ? src.lastSeen : "everyone",
    profilePhoto: allowedVisibility.has(src.profilePhoto) ? src.profilePhoto : "everyone",
    about: allowedVisibility.has(src.about) ? src.about : "everyone",
    readReceipts: typeof src.readReceipts === "boolean" ? src.readReceipts : true,
    disappearing: allowedDisappearing.has(src.disappearing) ? src.disappearing : "off"
  };
}

function buildCleanMessage(msg, senderUserId) {
  if (!isPlainObject(msg)) return { error: "Invalid payload format." };
  if (!isSafeId(msg.id, 64)) return { error: "Invalid message identifier." };
  if (typeof msg.chatId !== "string" || !msg.chatId.trim() || msg.chatId.length > 50) {
    return { error: "Invalid chat identifier." };
  }
  if (typeof msg.sender !== "string" || msg.sender !== senderUserId || msg.sender.length > 50) {
    return { error: "Security error: Sender identity mismatch." };
  }
  if (!["text", "image", "doc", "location", "voice", "deleted"].includes(msg.type)) {
    return { error: "Invalid message type." };
  }
  if (typeof msg.text !== "string") {
    return { error: "Message payload text must be a string." };
  }
  if (msg.size !== undefined && (typeof msg.size !== "number" || !Number.isFinite(msg.size) || msg.size < 0 || msg.size > 15 * 1024 * 1024)) {
    return { error: "File exceeds maximum upload size (15MB)." };
  }

  const isUnencrypted = msg.isUnencrypted !== false;
  if (!isUnencrypted) {
    if (typeof msg.iv !== "string" || !msg.iv || typeof msg.encryptedKey !== "string" || !msg.encryptedKey) {
      return { error: "Encrypted message missing required key or IV metadata." };
    }
    if (msg.senderEncryptedKey !== undefined && msg.senderEncryptedKey !== null && typeof msg.senderEncryptedKey !== "string") {
      return { error: "Invalid sender encrypted key metadata." };
    }
  }

  const cleanMsg = {
    id: msg.id,
    chatId: msg.chatId,
    sender: senderUserId,
    text: isUnencrypted ? sanitizeHTMLInput(msg.text) : msg.text,
    timestamp: Date.now(),
    type: msg.type,
    status: "sent",
    isUnencrypted
  };

  if (!isUnencrypted) {
    cleanMsg.encryptedKey = msg.encryptedKey;
    if (typeof msg.senderEncryptedKey === "string") {
      cleanMsg.senderEncryptedKey = msg.senderEncryptedKey;
    }
    cleanMsg.iv = msg.iv;
  }

  if (typeof msg.fileName === "string" && msg.fileName.trim()) {
    cleanMsg.fileName = sanitizeHTMLInput(path.basename(msg.fileName).replace(/\.\./g, "").slice(0, 120));
  }
  if (typeof msg.size === "number") {
    cleanMsg.size = msg.size;
  }
  if (typeof msg.caption === "string" && msg.caption) {
    cleanMsg.caption = sanitizeHTMLInput(msg.caption.slice(0, 500));
  }
  if (typeof msg.latitude === "number" && Number.isFinite(msg.latitude)) {
    cleanMsg.latitude = msg.latitude;
  }
  if (typeof msg.longitude === "number" && Number.isFinite(msg.longitude)) {
    cleanMsg.longitude = msg.longitude;
  }

  return { message: cleanMsg };
}

function buildCleanStatus(statusObj, senderUserId) {
  if (!isPlainObject(statusObj)) return { error: "Invalid status payload." };
  if (statusObj.type !== "text" && statusObj.type !== "image") {
    return { error: "Invalid status type." };
  }

  const cleanStatus = {
    id: isSafeId(statusObj.id, 64) ? statusObj.id : `status-${senderUserId}-${Date.now()}`,
    botId: senderUserId,
    type: statusObj.type,
    text: typeof statusObj.text === "string" ? sanitizeHTMLInput(statusObj.text.slice(0, 500)) : "",
    timestamp: Date.now()
  };

  if (statusObj.type === "image") {
    if (typeof statusObj.image !== "string") {
      return { error: "Status image is required." };
    }
    if (statusObj.image.length > 10 * 1024 * 1024) {
      return { error: "Status image size limit exceeded (Max 10MB)." };
    }
    const isSafeImage = /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(statusObj.image) || /^https:\/\//i.test(statusObj.image);
    if (!isSafeImage) {
      return { error: "Invalid status image format." };
    }
    cleanStatus.image = statusObj.image;
  } else {
    const bg = typeof statusObj.background === "string" ? statusObj.background.trim() : "";
    const isSafeBg = /^(#[0-9a-fA-F]{3,8}|linear-gradient\([0-9a-zA-Z#%,.\s-]+\))$/.test(bg);
    cleanStatus.background = isSafeBg ? bg : "#7158e2";
  }

  return { status: cleanStatus };
}

// Helper to read database JSON files
function readJSON(file, defaultData = []) {
  try {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (!raw) return defaultData;
      return JSON.parse(raw);
    }
  } catch (err) {
    console.error(`Error reading ${file}:`, err);
  }
  return defaultData;
}

// Layer 18: Atomic Database file writing (write to unique temp file, then rename atomically)
function writeJSON(file, data) {
  const tempPath = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tempPath, file);
    return true;
  } catch (err) {
    console.error(`Error atomically writing ${file}:`, err);
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    return false;
  }
}

// Bot Responses Logic
const BOT_RESPONSE_ENGINE = {
  "bot-alice": {
    greetings: ["Hey! What's coding today? 💻", "Hi! Hope your compilers aren't throwing warnings.", "Hello! Just finished updating my node dependencies 💀"],
    keywords: [
      { keys: ["leak", "bug", "error", "crash", "compile", "run", "broken"], replies: ["Ugh! Did you try console.logging every line? 😅 Or check stackoverflow?", "Check if there is a circular dependency. That always leaks memory in JS.", "It works on my machine! 🤷‍♀️ Let's do a git pull and verify."] },
      { keys: ["work", "project", "app", "website", "code"], replies: ["Building a WhatsApp clone? That's awesome! Check out the Web Audio API.", "JavaScript is fun until you try to compare `[] === ![]` which is somehow true... 😂"] }
    ],
    default: ["Let's grab coffee soon! ☕ I need to step away from this terminal.", "Git commit -m 'Fixed formatting (broken whole app)'. Classic! 😭"]
  },
  "bot-bob": {
    greetings: ["Good day. Hope we are making progress on our sprints.", "Hello. Please share your status update for the daily standup."],
    keywords: [
      { keys: ["update", "status", "ready", "finish", "done", "slide", "presentation"], replies: ["Excellent work. Please upload the deck to the shared workspace for feedback.", "Great. Send me the link so I can review before the sync call with stakeholders."] }
    ],
    default: ["Let's schedule a alignment sync tomorrow at 10 AM. 📅", "Please make sure all changes are documented in the project wiki. 💼"]
  },
  "bot-charlie": {
    greetings: ["Hello my dear! How are you doing? ❤️👵", "Hi sweetie! Hope you are taking proper care of yourself."],
    keywords: [
      { keys: ["eat", "food", "dinner", "lunch", "hungry", "cookie", "cook"], replies: ["You must eat healthy meals! I am making delicious pot roast today. 🍲", "I will bake some fresh chocolate chip cookies and send them over to you!"] }
    ],
    default: ["Remember to take small breaks and rest your eyes, dear. 👀👵", "I'm trying to learn how to send these emoji symbols. Hope I got it right! 😊"]
  },
  "bot-david": {
    greetings: ["Let's get it! Ready to crush today's goals? 💪", "Rise and shine! The weights are waiting. No excuses!"],
    keywords: [
      { keys: ["workout", "gym", "squat", "lift", "lazy", "tired", "run"], replies: ["Tired? That is just mental weakness. Get up, put your shoes on, and push! 🏆", "Consistency beats talent every single time. 45 minutes of heavy sweat today. Let's go!"] }
    ],
    default: ["Excuses don't burn calories. Sweat does! 🏋️‍♂️💪", "Your only limit is you. Break through that mental barrier!"]
  },
  "bot-eva": {
    greetings: ["Kon'nichiwa! 🇯🇵 Spot me in the streets of Shibuya!", "Hey wanderer! Where is our next flight heading? ✈️🗺️"],
    keywords: [
      { keys: ["where", "location", "hotel", "tokyo", "japan", "coordinate"], replies: ["Currently filming near Senso-ji Temple. The architecture is breathtaking! 🏮", "Check the shared location I sent earlier. It's the best local ramen shop!"] }
    ],
    default: ["Travel is the only thing you buy that makes you richer. ✈️🗺️", "Next stop: Kyoto! The bamboo forest awaits. 🎋"]
  }
};

function generateBotResponse(botId, messageText) {
  const engine = BOT_RESPONSE_ENGINE[botId] || BOT_RESPONSE_ENGINE["bot-alice"];
  const textClean = (typeof messageText === "string" ? messageText : "").toLowerCase().trim();
  for (const group of engine.keywords) {
    if (group.keys.some(k => textClean.includes(k))) {
      return group.replies[Math.floor(Math.random() * group.replies.length)];
    }
  }
  const greetingsList = ["hi", "hello", "hey", "morning", "yo"];
  if (greetingsList.some(g => textClean === g || textClean.startsWith(g + " ") || textClean.startsWith(g + ",") || textClean.startsWith(g + "!"))) {
    return engine.greetings[Math.floor(Math.random() * engine.greetings.length)];
  }
  return engine.default[Math.floor(Math.random() * engine.default.length)];
}

// API Endpoint to Reset DB with admin key verification (Layer 22)
app.post("/api/reset", (req, res) => {
  const secureToken = process.env.ADMIN_RESET_TOKEN;
  if (!secureToken) {
    return res.status(503).json({ success: false, error: "Server reset is disabled (ADMIN_RESET_TOKEN not configured)." });
  }
  const token = req.headers["x-admin-reset-token"];
  if (typeof token !== "string" || !token) {
    return res.status(403).json({ success: false, error: "Access Denied. Invalid admin token." });
  }
  const tokenBuf = Buffer.from(token);
  const expectedBuf = Buffer.from(secureToken);
  if (tokenBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(tokenBuf, expectedBuf)) {
    return res.status(403).json({ success: false, error: "Access Denied. Invalid admin token." });
  }

  writeJSON(MESSAGES_FILE, []);
  writeJSON(STATUSES_FILE, []);
  writeJSON(CALLS_FILE, []);
  writeJSON(USERS_FILE, []);
  writeJSON(GROUPS_FILE, []);
  writeJSON(KEYS_FILE, {});
  userKeys = {};
  activeOTPs = {};
  res.json({ success: true, message: "Server database reset." });
});

// API Endpoint to get user profile by phone
app.get("/api/profile", (req, res) => {
  const { phone } = req.query;
  if (typeof phone !== "string" || !phone.trim()) {
    return res.status(400).json({ success: false, error: "Phone number required" });
  }

  const normalizedPhone = phone.trim();
  const users = readJSON(USERS_FILE);
  const user = users.find(u => u.phone === normalizedPhone);
  if (user) {
    res.json({ success: true, exists: true, profile: user });
  } else {
    res.json({ success: true, exists: false });
  }
});

// API Endpoint to create/update user profile (Sanitized - Layer 6 & 23)
app.post("/api/profile", (req, res) => {
  const body = req.body || {};
  let { phone, name, avatar, bio, userId } = body;
  if (typeof phone !== "string" || typeof name !== "string" || phone.trim().length < 6 || phone.trim().length > 24 || !name.trim() || name.trim().length > 50) {
    return res.status(400).json({ success: false, error: "Valid Phone and Name are required" });
  }

  phone = sanitizeHTMLInput(phone.trim());
  name = sanitizeHTMLInput(name.trim());
  avatar = sanitizeAvatarUrl(avatar, "");
  bio = typeof bio === "string" ? sanitizeHTMLInput(bio.trim().slice(0, 200)) : "";
  userId = typeof userId === "string" ? sanitizeHTMLInput(userId.trim().slice(0, 50)) : "";

  const users = readJSON(USERS_FILE);
  const existingIdx = users.findIndex(u => u.phone === phone);
  const existing = existingIdx >= 0 ? users[existingIdx] : null;

  const profile = {
    phone,
    name,
    avatar,
    bio,
    userId: existing && existing.userId ? existing.userId : userId,
    ...(existing && existing.privacy ? { privacy: existing.privacy } : {})
  };

  if (existingIdx >= 0) {
    users[existingIdx] = profile;
  } else {
    users.push(profile);
  }

  writeJSON(USERS_FILE, users);
  res.json({ success: true, profile });
});

// API Endpoint to get Firebase Configuration
app.get("/api/firebase-config", (req, res) => {
  const config = {
    apiKey: process.env.FIREBASE_API_KEY,
    authDomain: process.env.FIREBASE_AUTH_DOMAIN,
    projectId: process.env.FIREBASE_PROJECT_ID,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.FIREBASE_APP_ID
  };
  if (config.apiKey) {
    res.json({ success: true, config });
  } else {
    res.json({ success: false, error: "Firebase configuration is not defined." });
  }
});

const MAX_OTP_ATTEMPTS = 5;

function pruneExpiredOTPs(now = Date.now()) {
  for (const [phone, entry] of Object.entries(activeOTPs)) {
    if (!entry || now > entry.expiry) {
      delete activeOTPs[phone];
    }
  }
}

// API Endpoint to Generate and Send OTP via Twilio
app.post("/api/send-otp", async (req, res) => {
  const { phoneNumber } = req.body || {};
  if (typeof phoneNumber !== "string" || phoneNumber.trim().length < 6 || phoneNumber.trim().length > 24) {
    return res.status(400).json({ success: false, error: "Valid phone number is required." });
  }
  const normalizedPhone = phoneNumber.trim();
  pruneExpiredOTPs();

  // Generate 6-digit cryptographically random code
  const code = crypto.randomInt(100000, 1000000).toString();
  activeOTPs[normalizedPhone] = {
    code: code,
    expiry: Date.now() + 5 * 60 * 1000, // 5 minutes validity
    attempts: 0
  };

  if (twilioClient && process.env.TWILIO_PHONE_NUMBER) {
    try {
      await twilioClient.messages.create({
        body: `Your WhatsApp Web Clone verification code is: ${code}`,
        from: process.env.TWILIO_PHONE_NUMBER,
        to: normalizedPhone
      });
      console.log(`[SMS Success] OTP code sent successfully to ${normalizedPhone}`);
      res.json({ success: true });
    } catch (err) {
      console.error(`[SMS Error] Failed to dispatch SMS via Twilio to ${normalizedPhone}:`, err);
      console.warn(`\n----------------------------------------\n[DEMO CODE NOTICE] Twilio dispatch failed!\nOTP verification code generated for ${normalizedPhone}: ${code}\n----------------------------------------\n`);
      res.status(500).json({ success: false, error: "Twilio dispatch failed. Code was printed to server terminal." });
    }
  } else {
    // Print to terminal for local simulation in case Twilio is not yet configured
    console.warn(`\n----------------------------------------\n[DEMO CODE NOTICE] Twilio not configured!\nOTP verification code generated for ${normalizedPhone}: ${code}\n----------------------------------------\n`);
    res.status(500).json({ success: false, error: "Twilio credentials are not configured on the server. Code was printed to server terminal." });
  }
});

// API Endpoint to Verify OTP Code
app.post("/api/verify-otp", (req, res) => {
  const { phoneNumber, code } = req.body || {};
  if (typeof phoneNumber !== "string" || typeof code !== "string" || !phoneNumber.trim() || !code.trim()) {
    return res.status(400).json({ success: false, error: "Phone number and verification code are required." });
  }

  const normalizedPhone = phoneNumber.trim();
  const normalizedCode = code.trim();
  const record = activeOTPs[normalizedPhone];
  if (!record) {
    return res.status(400).json({ success: false, error: "No OTP request found for this phone number." });
  }

  if (Date.now() > record.expiry) {
    delete activeOTPs[normalizedPhone];
    return res.status(400).json({ success: false, error: "Verification code has expired." });
  }

  const codeBuf = Buffer.from(normalizedCode);
  const expectedBuf = Buffer.from(record.code);
  const isMatch = codeBuf.length === expectedBuf.length && crypto.timingSafeEqual(codeBuf, expectedBuf);

  if (isMatch) {
    delete activeOTPs[normalizedPhone];
    res.json({ success: true });
  } else {
    record.attempts = (record.attempts || 0) + 1;
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      delete activeOTPs[normalizedPhone];
      return res.status(429).json({ success: false, error: "Too many failed attempts. Please request a new code." });
    }
    res.status(400).json({ success: false, error: "Incorrect verification code." });
  }
});

// Socket.io Real-Time Event Loop
let connectedClients = {}; // socket.id -> { username, avatar, bio, userId, sharePresence, privacy }
let userKeys = readJSON(KEYS_FILE, {});

function emitToUser(userId, event, data) {
  let delivered = false;
  for (const client of Object.values(connectedClients)) {
    if (client.userId === userId) {
      io.to(client.socketId).emit(event, data);
      delivered = true;
    }
  }
  return delivered;
}

function broadcastRosterUpdate() {
  const uniqueUsers = new Map();
  for (const c of Object.values(connectedClients)) {
    const privacy = c.privacy || { lastSeen: "everyone", profilePhoto: "everyone", about: "everyone", readReceipts: true, disappearing: "off" };
    const status = (privacy.lastSeen === "nobody" || c.sharePresence === false) ? "" : "online";
    const avatar = privacy.profilePhoto === "nobody" ? "https://api.dicebear.com/7.x/adventurer/svg?seed=placeholder" : c.avatar;
    const bio = privacy.about === "nobody" ? "Hey! I am using WhatsApp." : c.bio;

    uniqueUsers.set(c.userId, {
      userId: c.userId,
      username: c.username,
      avatar: avatar,
      bio: bio,
      status: status
    });
  }

  io.emit("roster-update", {
    onlineUsers: Array.from(uniqueUsers.values()),
    bots: BOTS
  });
}

// IP Connection mapping to prevent Socket connection flooding (Layer 12)
const ipConnections = {};

io.use((socket, next) => {
  const ip = socket.handshake.address;
  ipConnections[ip] = (ipConnections[ip] || 0) + 1;
  
  if (ipConnections[ip] > 15) {
    console.warn(`[Security Alert] Socket limit reached for IP: ${ip}`);
    ipConnections[ip]--;
    return next(new Error("Connection rate limit exceeded (Max 15 concurrent tabs)."));
  }
  
  socket.on("disconnect", () => {
    if (ipConnections[ip] > 1) {
      ipConnections[ip]--;
    } else {
      delete ipConnections[ip];
    }
  });
  
  next();
});

io.on("connection", (socket) => {
  console.log(`Socket connected: ${socket.id}`);

  // Layer 15: Socket Message Rate Limiter state per socket
  let messageCount = 0;
  let resetTime = Date.now() + 1000;
  
  // Layer 17: Typing Event Flood Prevention
  let lastTypingTime = 0;

  // User join (with Layer 13 connection limit & Layer 16 Sanitization)
  socket.on("user-join", (payload) => {
    if (!isPlainObject(payload)) return;
    const { username, avatar, bio, userId, privacy } = payload;
    if (!userId || typeof userId !== "string" || userId.length > 50) return;
    if (!username || typeof username !== "string" || username.length > 50) return;
    
    // Layer 13: Cap active user sockets (Max 3 concurrent tabs per user)
    const existingSockets = Object.values(connectedClients).filter(c => c.userId === userId);
    if (existingSockets.length >= 3) {
      const oldestSocket = existingSockets[0];
      const oldestSocketObj = io.sockets.sockets.get(oldestSocket.socketId);
      if (oldestSocketObj) {
        oldestSocketObj.emit("forced-logout", { message: "Too many concurrent connections. Logged out." });
        oldestSocketObj.disconnect(true);
      }
    }

    // Layer 16: Sanitize join info and normalize privacy config
    const cleanUsername = sanitizeHTMLInput(username);
    const cleanBio = sanitizeHTMLInput(typeof bio === "string" && bio.trim() ? bio.slice(0, 200) : "Hey there! I am using WhatsApp.");
    const cleanAvatar = sanitizeAvatarUrl(avatar, "");
    const cleanPrivacy = normalizePrivacySettings(privacy);

    connectedClients[socket.id] = { 
      username: cleanUsername, 
      avatar: cleanAvatar, 
      bio: cleanBio, 
      userId, 
      sharePresence: cleanPrivacy.lastSeen !== "nobody", 
      privacy: cleanPrivacy,
      socketId: socket.id 
    };
    
    // Broadcast roster sync
    broadcastRosterUpdate();

    // Send history messages
    const allMsgs = readJSON(MESSAGES_FILE);
    const groups = readJSON(GROUPS_FILE);
    
    const myGroups = groups.filter(g => g && Array.isArray(g.members) && g.members.includes(userId));
    const myGroupIds = myGroups.map(g => g.id);

    const userMsgs = allMsgs.filter(m => 
      (m.chatId === userId || m.sender === userId || myGroupIds.includes(m.chatId)) &&
      (!m.deletedBy || !m.deletedBy.includes(userId))
    );
    socket.emit("history-messages", userMsgs);

    // Send group list history
    socket.emit("history-groups", myGroups);
    
    // Filter expired statuses (older than 24h) on login
    const cutoffTime = Date.now() - (24 * 60 * 60 * 1000);
    const activeStatuses = readJSON(STATUSES_FILE).filter(s => s.timestamp > cutoffTime);
    socket.emit("history-statuses", activeStatuses);
    socket.emit("history-calls", readJSON(CALLS_FILE));

    // Send all existing users' public keys
    socket.emit("public-key-sync", userKeys);
  });

  // Share user's public crypto key
  socket.on("share-public-key", (payload) => {
    if (!isPlainObject(payload)) return;
    const senderClient = connectedClients[socket.id];
    const { userId, publicKey } = payload;
    if (!senderClient || senderClient.userId !== userId) return;
    if (!isPlainObject(publicKey) || publicKey.kty !== "RSA" || typeof publicKey.n !== "string" || typeof publicKey.e !== "string") {
      return;
    }
    userKeys[userId] = publicKey;
    writeJSON(KEYS_FILE, userKeys);
    socket.broadcast.emit("public-key-update", { userId, publicKey });
  });

  // Toggle online status presence visibility
  socket.on("presence-privacy-toggle", (payload) => {
    if (!isPlainObject(payload)) return;
    const { enabled } = payload;
    if (typeof enabled !== "boolean") return;
    if (connectedClients[socket.id]) {
      connectedClients[socket.id].sharePresence = enabled;
      broadcastRosterUpdate();
    }
  });

  // Handle privacy settings update
  socket.on("privacy-update", (privacyObj) => {
    if (!isPlainObject(privacyObj)) return;
    if (connectedClients[socket.id]) {
      const normalized = normalizePrivacySettings(privacyObj);
      connectedClients[socket.id].privacy = normalized;
      connectedClients[socket.id].sharePresence = normalized.lastSeen !== "nobody";
      
      // Save privacy config to server's registered user database
      const userId = connectedClients[socket.id].userId;
      const users = readJSON(USERS_FILE);
      const userIdx = users.findIndex(u => u.userId === userId);
      if (userIdx >= 0) {
        users[userIdx].privacy = normalized;
        writeJSON(USERS_FILE, users);
      }
      
      broadcastRosterUpdate();
    }
  });

  // Client messages message (Direct vs Group routing) (Harden - Layer 14, 15, 16, 21, 27)
  socket.on("send-message", (msg) => {
    const senderClient = connectedClients[socket.id];
    if (!senderClient) {
      return socket.emit("error", { message: "Authentication required before sending messages." });
    }

    // Layer 15: Socket Message Rate Limiting
    const now = Date.now();
    if (now > resetTime) {
      messageCount = 0;
      resetTime = now + 1000;
    }
    messageCount++;
    if (messageCount > 5) {
      return socket.emit("error", { message: "Rate limit exceeded (Max 5 messages/sec). Please slow down." });
    }

    // Layer 14, 16, 21: Strict message payload validation, sanitization, and clean record construction
    const built = buildCleanMessage(msg, senderClient.userId);
    if (built.error) {
      return socket.emit("error", { message: built.error });
    }
    const cleanMsg = built.message;

    // Layer 27: Enforce Server E2EE Protocol for human-to-human direct chats
    const isHumanRecipient = !BOTS.some(b => b.id === cleanMsg.chatId) && !cleanMsg.chatId.startsWith("group-");
    if (isHumanRecipient && cleanMsg.isUnencrypted !== false) {
      const keysRegistry = readJSON(KEYS_FILE, {});
      const hasSenderKey = keysRegistry[cleanMsg.sender];
      const hasRecipientKey = keysRegistry[cleanMsg.chatId];
      if (hasSenderKey && hasRecipientKey) {
        return socket.emit("error", { message: "Security error: End-to-end encryption is required for this chat." });
      }
    }

    const recipientId = cleanMsg.chatId;
    const groups = readJSON(GROUPS_FILE);
    const targetGroup = groups.find(g => g && g.id === recipientId && Array.isArray(g.members));

    if (recipientId.startsWith("group-") && (!targetGroup || !targetGroup.members.includes(senderClient.userId))) {
      return socket.emit("error", { message: "Access denied: You are not a member of this group." });
    }

    const allMsgs = readJSON(MESSAGES_FILE);
    allMsgs.push(cleanMsg);
    writeJSON(MESSAGES_FILE, allMsgs);

    if (targetGroup) {
      targetGroup.members.forEach(memberId => {
        if (memberId !== cleanMsg.sender) {
          emitToUser(memberId, "receive-message", cleanMsg);
        }
      });
    } else {
      if (emitToUser(recipientId, "receive-message", cleanMsg)) {
        socket.emit("message-delivery-feedback", { id: cleanMsg.id, status: "read" });
      } else {
        const isBot = BOTS.some(b => b.id === recipientId);
        if (isBot) {
          setTimeout(() => {
            socket.emit("bot-typing-status", { botId: recipientId, typing: true });
            setTimeout(() => {
              const botReplyText = generateBotResponse(recipientId, cleanMsg.text || "");
              const botMsg = {
                id: "msg-bot-" + Date.now(),
                chatId: cleanMsg.sender,
                sender: recipientId,
                text: botReplyText,
                timestamp: Date.now(),
                type: "text",
                status: "read",
                isUnencrypted: true
              };

              const updatedMsgs = readJSON(MESSAGES_FILE);
              updatedMsgs.push(botMsg);
              writeJSON(MESSAGES_FILE, updatedMsgs);

              socket.emit("bot-typing-status", { botId: recipientId, typing: false });
              socket.emit("receive-message", botMsg);
            }, 2000);
          }, 1200);
        }
      }
    }
  });

  // Pin message action (scoped to chat participants/group members)
  socket.on("pin-message", (payload) => {
    if (!isPlainObject(payload)) return;
    const senderClient = connectedClients[socket.id];
    if (!senderClient) return;
    const { chatId, msgId, text } = payload;
    if (typeof chatId !== "string" || !chatId.trim() || chatId.length > 50 || !isSafeId(msgId, 64)) return;

    const safeText = sanitizeHTMLInput(typeof text === "string" ? text.slice(0, 500) : "");
    const groups = readJSON(GROUPS_FILE);
    const targetGroup = groups.find(g => g && g.id === chatId && Array.isArray(g.members));

    if (chatId.startsWith("group-")) {
      if (!targetGroup || !targetGroup.members.includes(senderClient.userId)) return;
      targetGroup.members.forEach(memberId => {
        emitToUser(memberId, "message-pinned-broadcast", { chatId, msgId, text: safeText });
      });
    } else if (targetGroup) {
      if (!targetGroup.members.includes(senderClient.userId)) return;
      targetGroup.members.forEach(memberId => {
        emitToUser(memberId, "message-pinned-broadcast", { chatId, msgId, text: safeText });
      });
    } else {
      emitToUser(senderClient.userId, "message-pinned-broadcast", { chatId, msgId, text: safeText });
      emitToUser(chatId, "message-pinned-broadcast", { chatId: senderClient.userId, msgId, text: safeText });
    }
  });

  socket.on("unpin-message", (payload) => {
    if (!isPlainObject(payload)) return;
    const senderClient = connectedClients[socket.id];
    if (!senderClient) return;
    const { chatId } = payload;
    if (typeof chatId !== "string" || !chatId.trim() || chatId.length > 50) return;

    const groups = readJSON(GROUPS_FILE);
    const targetGroup = groups.find(g => g && g.id === chatId && Array.isArray(g.members));

    if (chatId.startsWith("group-")) {
      if (!targetGroup || !targetGroup.members.includes(senderClient.userId)) return;
      targetGroup.members.forEach(memberId => {
        emitToUser(memberId, "message-unpinned-broadcast", { chatId });
      });
    } else if (targetGroup) {
      if (!targetGroup.members.includes(senderClient.userId)) return;
      targetGroup.members.forEach(memberId => {
        emitToUser(memberId, "message-unpinned-broadcast", { chatId });
      });
    } else {
      emitToUser(senderClient.userId, "message-unpinned-broadcast", { chatId });
      emitToUser(chatId, "message-unpinned-broadcast", { chatId: senderClient.userId });
    }
  });

  // Delete message action
  socket.on("delete-message", (payload) => {
    if (!isPlainObject(payload)) return;
    const senderClient = connectedClients[socket.id];
    if (!senderClient) return;
    const { msgId, target } = payload;
    if (typeof msgId !== "string" || (target !== "everyone" && target !== "me")) return;

    const allMsgs = readJSON(MESSAGES_FILE);
    const msgIdx = allMsgs.findIndex(m => m.id === msgId);
    if (msgIdx === -1) return;

    const msg = allMsgs[msgIdx];
    const groups = readJSON(GROUPS_FILE);
    const msgGroup = groups.find(g => g && g.id === msg.chatId && Array.isArray(g.members));
    const isParticipant = msg.sender === senderClient.userId ||
      msg.chatId === senderClient.userId ||
      (msgGroup && msgGroup.members.includes(senderClient.userId));
    if (!isParticipant) return;

    if (target === "everyone") {
      if (msg.sender !== senderClient.userId) {
        socket.emit("delete-failed", { error: "You can only delete your own messages for everyone." });
        return;
      }

      // Check 1-hour deletion limit constraint
      const ageMs = Date.now() - Number(msg.timestamp || 0);
      if (ageMs > 3600000) {
        socket.emit("delete-failed", { error: "Messages older than 1 hour cannot be deleted for everyone." });
        return;
      }

      msg.text = "🚫 This message was deleted";
      msg.type = "deleted";
      msg.isDeletedForEveryone = true;
      delete msg.encryptedKey;
      delete msg.senderEncryptedKey;
      delete msg.iv;
      delete msg.fileName;
      writeJSON(MESSAGES_FILE, allMsgs);

      io.emit("message-deleted-broadcast", { msgId, target: "everyone" });
    } else {
      // Delete for Me using authenticated socket userId
      if (!Array.isArray(msg.deletedBy)) msg.deletedBy = [];
      if (!msg.deletedBy.includes(senderClient.userId)) {
        msg.deletedBy.push(senderClient.userId);
      }
      writeJSON(MESSAGES_FILE, allMsgs);
      socket.emit("message-deleted-broadcast", { msgId, target: "me" });
    }
  });

  // Create Group Chat channel (Layer 14 & 16)
  socket.on("create-group", (payload) => {
    if (!isPlainObject(payload)) return;
    const creator = connectedClients[socket.id];
    if (!creator) return;
    const { groupName, members } = payload;
    if (!groupName || typeof groupName !== "string" || groupName.length > 50) return;
    if (!Array.isArray(members) || members.length === 0 || members.length > 100) return;

    const cleanGroupName = sanitizeHTMLInput(groupName);
    const cleanMembers = [...new Set([
      creator.userId,
      ...members.filter(m => typeof m === "string" && m.trim().length > 0).map(m => sanitizeHTMLInput(m))
    ])];

    const groups = readJSON(GROUPS_FILE);
    const newGroup = {
      id: "group-" + Date.now(),
      name: cleanGroupName,
      members: cleanMembers,
      avatar: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(cleanGroupName)}`,
      status: `${cleanMembers.length} participants`,
      isGroup: true
    };
    groups.push(newGroup);
    writeJSON(GROUPS_FILE, groups);

    cleanMembers.forEach(memberId => {
      emitToUser(memberId, "group-created", newGroup);
    });
  });

  // User Keyboard typing presence broadcasts (Layer 17: flood check)
  socket.on("typing-state", (payload) => {
    if (!isPlainObject(payload)) return;
    const { recipientId, typing } = payload;
    if (typeof recipientId !== "string") return;
    const now = Date.now();
    if (now - lastTypingTime < 100) return; // 100ms debounce rate limit
    lastTypingTime = now;

    const sender = connectedClients[socket.id];
    if (!sender) return;

    if (sender.sharePresence === false) return;

    const groups = readJSON(GROUPS_FILE);
    const targetGroup = groups.find(g => g && g.id === recipientId && Array.isArray(g.members));

    if (targetGroup) {
      if (!targetGroup.members.includes(sender.userId)) return;
      targetGroup.members.forEach(memberId => {
        if (memberId !== sender.userId) {
          emitToUser(memberId, "peer-typing-state", {
            chatId: recipientId,
            peerName: sender.username,
            typing: typing
          });
        }
      });
    } else {
      emitToUser(recipientId, "peer-typing-state", {
        chatId: sender.userId,
        peerName: sender.username,
        typing: typing
      });
    }
  });

  // P2P WebRTC Signalling Channels
  socket.on("call-dial", (payload) => {
    if (!isPlainObject(payload)) return;
    const { recipientId, callType } = payload;
    if (typeof recipientId !== "string" || !recipientId.trim() || recipientId.length > 50) return;
    if (callType !== "voice" && callType !== "video") return;
    const caller = connectedClients[socket.id];
    if (!caller || recipientId === caller.userId) return;

    const delivered = emitToUser(recipientId, "call-incoming-alert", {
      callerId: caller.userId,
      callerName: caller.username,
      callerAvatar: caller.avatar,
      callType: callType
    });
    if (!delivered) {
      const isBot = BOTS.some(b => b.id === recipientId);
      if (isBot) {
        socket.emit("call-connection-established");
      } else {
        socket.emit("call-user-offline");
      }
    }
  });

  socket.on("call-hangup", (payload) => {
    if (!isPlainObject(payload)) return;
    const sender = connectedClients[socket.id];
    if (!sender) return;
    const { recipientId } = payload;
    if (typeof recipientId !== "string" || !recipientId.trim() || recipientId.length > 50) return;
    emitToUser(recipientId, "call-hangup-alert");
  });

  socket.on("call-accept", (payload) => {
    if (!isPlainObject(payload)) return;
    const sender = connectedClients[socket.id];
    if (!sender) return;
    const { callerId } = payload;
    if (typeof callerId !== "string" || !callerId.trim() || callerId.length > 50) return;
    emitToUser(callerId, "call-connection-established");
  });

  // WebRTC SDP Signalling Handlers
  socket.on("webrtc-offer", (payload) => {
    if (!isPlainObject(payload)) return;
    const { offer, recipientId } = payload;
    if (!offer || typeof recipientId !== "string") return;
    const sender = connectedClients[socket.id];
    if (!sender) return;
    emitToUser(recipientId, "webrtc-offer", { offer, callerId: sender.userId });
  });

  socket.on("webrtc-answer", (payload) => {
    if (!isPlainObject(payload)) return;
    const { answer, callerId } = payload;
    if (!answer || typeof callerId !== "string") return;
    const sender = connectedClients[socket.id];
    if (!sender) return;
    emitToUser(callerId, "webrtc-answer", { answer, recipientId: sender.userId });
  });

  socket.on("webrtc-ice-candidate", (payload) => {
    if (!isPlainObject(payload)) return;
    const { candidate, recipientId } = payload;
    if (!candidate || typeof recipientId !== "string") return;
    const sender = connectedClients[socket.id];
    if (!sender) return;
    emitToUser(recipientId, "webrtc-ice-candidate", { candidate, senderId: sender.userId });
  });

  socket.on("call-log-record", (callRecord) => {
    const senderClient = connectedClients[socket.id];
    if (!senderClient || !isPlainObject(callRecord)) return;
    if (typeof callRecord.botId !== "string" || !callRecord.botId.trim()) return;
    if (callRecord.type !== "voice" && callRecord.type !== "video") return;
    if (callRecord.direction !== "incoming" && callRecord.direction !== "outgoing") return;

    const sanitizedRecord = {
      id: typeof callRecord.id === "string" ? sanitizeHTMLInput(callRecord.id.slice(0, 64)) : `call-${Date.now()}`,
      botId: sanitizeHTMLInput(callRecord.botId.slice(0, 50)),
      userId: senderClient.userId,
      type: callRecord.type,
      direction: callRecord.direction,
      status: callRecord.status === "missed" ? "missed" : "connected",
      timestamp: Date.now(),
      duration: typeof callRecord.duration === "number" && Number.isFinite(callRecord.duration) && callRecord.duration >= 0
        ? Math.floor(callRecord.duration)
        : 0
    };

    const allCalls = readJSON(CALLS_FILE);
    allCalls.push(sanitizedRecord);
    const trimmedCalls = allCalls.slice(-200);
    writeJSON(CALLS_FILE, trimmedCalls);
    io.emit("call-log-broadcast", trimmedCalls);
  });

  socket.on("post-status", (statusObj) => {
    const senderClient = connectedClients[socket.id];
    if (!senderClient) return;

    const built = buildCleanStatus(statusObj, senderClient.userId);
    if (built.error) {
      return socket.emit("error", { message: built.error });
    }

    let allStatuses = readJSON(STATUSES_FILE);
    allStatuses.push(built.status);
    
    // Auto-expiry: filter statuses older than 24 hours
    const cutoffTime = Date.now() - (24 * 60 * 60 * 1000);
    allStatuses = allStatuses.filter(s => s.timestamp > cutoffTime);
    
    writeJSON(STATUSES_FILE, allStatuses);
    io.emit("status-broadcast", allStatuses);
  });

  socket.on("disconnect", () => {
    if (connectedClients[socket.id]) {
      const closingUser = connectedClients[socket.id];
      console.log(`${closingUser.username} logged out.`);
      delete connectedClients[socket.id];
      broadcastRosterUpdate();
    }
  });
});

// API Endpoint to send Twilio invitation message to unregistered contacts
app.post("/api/invite-contact", async (req, res) => {
  const body = req.body || {};
  let { phoneNumber } = body;
  if (typeof phoneNumber !== "string" || phoneNumber.trim().length < 6 || phoneNumber.trim().length > 24) {
    return res.status(400).json({ success: false, error: "Valid phone number is required." });
  }

  phoneNumber = sanitizeHTMLInput(phoneNumber.trim());
  const appUrl = process.env.APP_URL || `http://localhost:${PORT}`;
  const inviteMsg = `Join my secure chat room on the WhatsApp Clone! Visit: ${appUrl}`;

  if (twilioClient && process.env.TWILIO_PHONE_NUMBER) {
    try {
      await twilioClient.messages.create({
        body: inviteMsg,
        from: process.env.TWILIO_PHONE_NUMBER,
        to: phoneNumber
      });
      console.log(`[SMS Invite Success] Invitation sent successfully to ${phoneNumber}`);
      res.json({ success: true, method: "twilio" });
    } catch (err) {
      console.error(`[SMS Invite Error] Failed to send Twilio invitation:`, err);
      res.status(500).json({ success: false, error: "Failed to dispatch Twilio invitation." });
    }
  } else {
    // Local simulation fallback
    console.warn(`\n----------------------------------------\n[DEMO CODE NOTICE] Twilio not configured!\nContact Invitation simulation for ${phoneNumber}:\n"${inviteMsg}"\n----------------------------------------\n`);
    res.json({ success: true, method: "simulation", message: "Twilio not configured. Invitation printed to server console." });
  }
});

// Health check endpoint for deployment probes and connection verification
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    status: "healthy",
    uptimeSeconds: Math.floor(process.uptime()),
    activeConnections: Object.keys(connectedClients).length
  });
});

// Return JSON for unknown /api/* routes instead of HTML 404 pages
app.use("/api", (req, res) => {
  res.status(404).json({ success: false, error: "API endpoint not found." });
});

// Return JSON errors for malformed JSON, payload limit, or CORS rejections
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ success: false, error: "Invalid JSON payload." });
  }
  if (err.type === "entity.too.large") {
    return res.status(413).json({ success: false, error: "Request payload too large." });
  }
  if (err.message === "Origin not allowed by CORS policy") {
    return res.status(403).json({ success: false, error: err.message });
  }
  console.error("Unhandled Express error:", err);
  return res.status(err.status || 500).json({ success: false, error: "Internal server error." });
});

function gracefulShutdown(signal) {
  console.log(`Received ${signal}. Closing server gracefully...`);
  io.close(() => {
    server.close(() => {
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`WhatsApp Clone Server listening on http://localhost:${PORT}`);
  });
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
}

module.exports = {
  app,
  server,
  io,
  sanitizeHTMLInput,
  isPlainObject,
  isSafeId,
  sanitizeAvatarUrl,
  normalizePrivacySettings,
  buildCleanMessage,
  buildCleanStatus,
  generateBotResponse,
  getAllowedOrigins
};
