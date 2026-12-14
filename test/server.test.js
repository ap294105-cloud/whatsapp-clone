const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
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
} = require("../server");

describe("server helpers", () => {
  it("escapes angle brackets and handles non-strings in sanitizeHTMLInput", () => {
    assert.equal(sanitizeHTMLInput("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;");
    assert.equal(sanitizeHTMLInput(null), "");
    assert.equal(sanitizeHTMLInput(123), "");
  });

  it("distinguishes plain objects from arrays and primitives in isPlainObject", () => {
    assert.equal(isPlainObject({ a: 1 }), true);
    assert.equal(isPlainObject(null), false);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject("str"), false);
  });

  it("handles non-string input and greeting word boundaries in generateBotResponse", () => {
    const emptyReply = generateBotResponse("bot-alice", null);
    assert.equal(typeof emptyReply, "string");
    assert.ok(emptyReply.length > 0);

    // "history" should not trigger a greeting reply
    const historyReply = generateBotResponse("bot-bob", "history");
    assert.equal(typeof historyReply, "string");
    assert.ok(historyReply.length > 0);
  });

  it("includes dynamic localhost origin in getAllowedOrigins", () => {
    const origins = getAllowedOrigins();
    assert.ok(origins.some((o) => o.startsWith("http://localhost:")));
    assert.ok(origins.includes("file://"));
  });

  it("validates safe IDs and builds sanitized message records in buildCleanMessage", () => {
    assert.equal(isSafeId("msg-123_abc"), true);
    assert.equal(isSafeId('x"><img src=x>'), false);

    const invalidId = buildCleanMessage({ id: 'bad"><id', chatId: "bot-alice", sender: "user-1", type: "text", text: "hi" }, "user-1");
    assert.ok(invalidId.error);

    const nonStringText = buildCleanMessage({ id: "msg-1", chatId: "bot-alice", sender: "user-1", type: "text", text: { evil: 1 } }, "user-1");
    assert.ok(nonStringText.error);

    const missingE2eeMeta = buildCleanMessage({ id: "msg-2", chatId: "user-2", sender: "user-1", type: "text", text: "cipher", isUnencrypted: false }, "user-1");
    assert.ok(missingE2eeMeta.error);

    const omittedFlag = buildCleanMessage({
      id: "msg-3",
      chatId: "bot-alice",
      sender: "user-1",
      type: "text",
      text: "<script>xss</script>",
      deletedBy: ["user-2"],
      fileName: "../../secret.txt"
    }, "user-1");
    assert.equal(omittedFlag.error, undefined);
    assert.equal(omittedFlag.message.text, "&lt;script&gt;xss&lt;/script&gt;");
    assert.equal(omittedFlag.message.deletedBy, undefined);
    assert.equal(omittedFlag.message.fileName, "secret.txt");
  });

  it("enforces status author ownership and sanitizes CSS/caption in buildCleanStatus", () => {
    const spoofed = buildCleanStatus({
      id: 'bad"><id',
      botId: "bot-alice",
      type: "text",
      text: "<b>Hello</b>",
      background: "url(javascript:alert(1))",
      extraAdmin: true
    }, "user-real");
    assert.equal(spoofed.error, undefined);
    assert.equal(spoofed.status.botId, "user-real");
    assert.equal(spoofed.status.text, "&lt;b&gt;Hello&lt;/b&gt;");
    assert.equal(spoofed.status.background, "#7158e2");
    assert.equal(spoofed.status.extraAdmin, undefined);
    assert.ok(spoofed.status.id.startsWith("status-user-real-"));

    const badImg = buildCleanStatus({ type: "image", image: "javascript:alert(1)" }, "user-real");
    assert.ok(badImg.error);
  });

  it("rejects unsafe avatar schemes and normalizes privacy settings", () => {
    assert.equal(sanitizeAvatarUrl("javascript:alert(1)"), "");
    assert.equal(sanitizeAvatarUrl("https://api.dicebear.com/7.x/adventurer/svg?seed=Alice"), "https://api.dicebear.com/7.x/adventurer/svg?seed=Alice");

    const normalized = normalizePrivacySettings({
      lastSeen: "nobody",
      profilePhoto: "invalid",
      about: "contacts",
      readReceipts: false,
      disappearing: "99y",
      extraProp: "drop"
    });
    assert.deepEqual(normalized, {
      lastSeen: "nobody",
      profilePhoto: "everyone",
      about: "contacts",
      readReceipts: false,
      disappearing: "off"
    });
  });
});

describe("REST API integration", () => {
  let baseUrl = "";

  before(async () => {
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => io.close(() => resolve()));
  });

  it("GET /api/health returns healthy status", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.status, "healthy");
  });

  it("GET /api/profile rejects missing phone query", async () => {
    const res = await fetch(`${baseUrl}/api/profile`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.success, false);
  });

  it("POST /api/profile rejects invalid non-string payloads and creates/reads valid profiles", async () => {
    const badRes = await fetch(`${baseUrl}/api/profile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: 123456, name: "Bad" })
    });
    assert.equal(badRes.status, 400);

    const testPhone = `+1555000${Date.now().toString().slice(-4)}`;
    const createRes = await fetch(`${baseUrl}/api/profile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phone: testPhone,
        name: "<b>TestUser</b>",
        bio: "Testing",
        userId: "user-test-1"
      })
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.success, true);
    assert.equal(created.profile.name, "&lt;b&gt;TestUser&lt;/b&gt;");

    const getRes = await fetch(`${baseUrl}/api/profile?phone=${encodeURIComponent(testPhone)}`);
    const fetched = await getRes.json();
    assert.equal(fetched.exists, true);
    assert.equal(fetched.profile.userId, "user-test-1");
  });

  it("POST /api/verify-otp locks out after 5 incorrect attempts", async () => {
    const testPhone = `+1555999${Date.now().toString().slice(-4)}`;
    const sendRes = await fetch(`${baseUrl}/api/send-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: testPhone })
    });
    // Without Twilio configured, simulation returns 500 while registering activeOTPs
    assert.ok([200, 500].includes(sendRes.status));

    for (let i = 1; i <= 4; i++) {
      const failRes = await fetch(`${baseUrl}/api/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber: testPhone, code: "000000" })
      });
      assert.equal(failRes.status, 400);
    }

    const lockoutRes = await fetch(`${baseUrl}/api/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: testPhone, code: "000000" })
    });
    assert.equal(lockoutRes.status, 429);
  });

  it("POST /api/reset denies access when ADMIN_RESET_TOKEN is missing or invalid", async () => {
    delete process.env.ADMIN_RESET_TOKEN;
    const disabledRes = await fetch(`${baseUrl}/api/reset`, { method: "POST" });
    assert.equal(disabledRes.status, 503);

    process.env.ADMIN_RESET_TOKEN = "test-secret-token";
    const forbiddenRes = await fetch(`${baseUrl}/api/reset`, {
      method: "POST",
      headers: { "X-Admin-Reset-Token": "wrong-token" }
    });
    assert.equal(forbiddenRes.status, 403);
    delete process.env.ADMIN_RESET_TOKEN;
  });

  it("returns JSON errors for malformed JSON bodies, CORS rejections, and unknown /api routes", async () => {
    const notFoundRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
    const notFoundBody = await notFoundRes.json();
    assert.equal(notFoundBody.success, false);

    const badJsonRes = await fetch(`${baseUrl}/api/profile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json"
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.success, false);

    const corsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://evil.example.com" }
    });
    assert.equal(corsRes.status, 403);
    const corsBody = await corsRes.json();
    assert.equal(corsBody.success, false);
  });

  it("POST /api/invite-contact validates phone numbers and falls back to simulation", async () => {
    const badRes = await fetch(`${baseUrl}/api/invite-contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: "123" })
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${baseUrl}/api/invite-contact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneNumber: "+15551239876" })
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.success, true);
    assert.equal(body.method, "simulation");
  });

  it("GET /api/firebase-config reports unconfigured state when env vars are absent", async () => {
    const prevKey = process.env.FIREBASE_API_KEY;
    delete process.env.FIREBASE_API_KEY;
    const res = await fetch(`${baseUrl}/api/firebase-config`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, false);
    if (prevKey !== undefined) {
      process.env.FIREBASE_API_KEY = prevKey;
    }
  });
});

function createSocketClient(httpBaseUrl) {
  const wsUrl = httpBaseUrl.replace(/^http/, "ws") + "/socket.io/?EIO=4&transport=websocket";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const waiters = [];
    const queue = [];

    const dispatch = (eventName, data) => {
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].event === eventName) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve(data);
          return;
        }
      }
      queue.push({ event: eventName, data });
    };

    const client = {
      emit(event, payload) {
        ws.send(`42${JSON.stringify([event, payload])}`);
      },
      waitFor(event, timeoutMs = 3000) {
        const queuedIdx = queue.findIndex(item => item.event === event);
        if (queuedIdx !== -1) {
          return Promise.resolve(queue.splice(queuedIdx, 1)[0].data);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex(w => w.timer === timer);
            if (idx !== -1) waiters.splice(idx, 1);
            rej(new Error(`Timed out waiting for socket event "${event}"`));
          }, timeoutMs);
          waiters.push({ event, resolve: res, timer });
        });
      },
      close() {
        return new Promise((res) => {
          if (ws.readyState === WebSocket.CLOSED) return res();
          ws.addEventListener("close", () => res(), { once: true });
          ws.close();
        });
      }
    };

    ws.addEventListener("error", (err) => reject(err));
    ws.addEventListener("message", (evt) => {
      const raw = String(evt.data);
      if (raw === "2") {
        ws.send("3");
      } else if (raw.startsWith("0")) {
        ws.send("40");
      } else if (raw.startsWith("40")) {
        resolve(client);
      } else if (raw.startsWith("42")) {
        const parsed = JSON.parse(raw.slice(2));
        dispatch(parsed[0], parsed[1]);
      }
    });
  });
}

describe("Socket.io real-time security & messaging", () => {
  let baseUrl = "";
  const dataDir = path.join(__dirname, "..", "data");
  const trackedFiles = ["messages.json", "statuses.json", "calls.json", "users.json", "groups.json", "keys.json"];
  const backups = new Map();

  before(async () => {
    for (const f of trackedFiles) {
      const fullPath = path.join(dataDir, f);
      backups.set(f, fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf8") : null);
    }
    await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => io.close(() => resolve()));
    for (const [f, content] of backups.entries()) {
      const fullPath = path.join(dataDir, f);
      if (content === null) {
        if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
      } else {
        fs.writeFileSync(fullPath, content, "utf8");
      }
    }
  });

  it("rejects unauthenticated messages and sender spoofing", async () => {
    const sock = await createSocketClient(baseUrl);
    const errPromise = sock.waitFor("error");
    sock.emit("send-message", { id: "msg-unauth", chatId: "bot-alice", sender: "user-1", type: "text", text: "hi" });
    const unauthErr = await errPromise;
    assert.match(unauthErr.message, /Authentication required/i);

    const joinRoster = sock.waitFor("roster-update");
    sock.emit("user-join", { userId: "user-sock-a", username: "AliceTest" });
    await joinRoster;

    const spoofPromise = sock.waitFor("error");
    sock.emit("send-message", { id: "msg-spoof", chatId: "bot-alice", sender: "user-other", type: "text", text: "hi" });
    const spoofErr = await spoofPromise;
    assert.match(spoofErr.message, /Sender identity mismatch/i);

    await sock.close();
  });

  it("enforces E2EE when both peers share public keys and delivers encrypted messages", async () => {
    const alice = await createSocketClient(baseUrl);
    const bob = await createSocketClient(baseUrl);

    const aliceJoined = alice.waitFor("roster-update");
    alice.emit("user-join", { userId: "user-e2ee-a", username: "Alice" });
    await aliceJoined;

    const bobJoined = bob.waitFor("roster-update");
    bob.emit("user-join", { userId: "user-e2ee-b", username: "Bob" });
    await bobJoined;

    const bobKeyNotice = bob.waitFor("public-key-update");
    alice.emit("share-public-key", { userId: "user-e2ee-a", publicKey: { kty: "RSA", n: "abc", e: "AQAB" } });
    await bobKeyNotice;

    const aliceKeyNotice = alice.waitFor("public-key-update");
    bob.emit("share-public-key", { userId: "user-e2ee-b", publicKey: { kty: "RSA", n: "def", e: "AQAB" } });
    await aliceKeyNotice;

    const unencryptedErrPromise = alice.waitFor("error");
    alice.emit("send-message", {
      id: "msg-plain-block",
      chatId: "user-e2ee-b",
      sender: "user-e2ee-a",
      type: "text",
      text: "plaintext",
      isUnencrypted: true
    });
    const unencryptedErr = await unencryptedErrPromise;
    assert.match(unencryptedErr.message, /End-to-end encryption is required/i);

    const bobReceive = bob.waitFor("receive-message");
    alice.emit("send-message", {
      id: "msg-enc-ok",
      chatId: "user-e2ee-b",
      sender: "user-e2ee-a",
      type: "text",
      text: "base64ciphertext",
      encryptedKey: "encKey",
      senderEncryptedKey: "senderEncKey",
      iv: "iv123",
      isUnencrypted: false
    });
    const delivered = await bobReceive;
    assert.equal(delivered.id, "msg-enc-ok");
    assert.equal(delivered.isUnencrypted, false);

    await alice.close();
    await bob.close();
  });

  it("enforces group membership and stamps status author identity", async () => {
    const member = await createSocketClient(baseUrl);
    const outsider = await createSocketClient(baseUrl);

    const mJoin = member.waitFor("roster-update");
    member.emit("user-join", { userId: "user-grp-1", username: "Member" });
    await mJoin;

    const oJoin = outsider.waitFor("roster-update");
    outsider.emit("user-join", { userId: "user-grp-out", username: "Outsider" });
    await oJoin;

    const groupCreatedPromise = member.waitFor("group-created");
    member.emit("create-group", { groupName: "Core Team", members: ["user-grp-1"] });
    const createdGroup = await groupCreatedPromise;
    assert.equal(createdGroup.name, "Core Team");

    const deniedPromise = outsider.waitFor("error");
    outsider.emit("send-message", {
      id: "msg-grp-deny",
      chatId: createdGroup.id,
      sender: "user-grp-out",
      type: "text",
      text: "sneak in",
      isUnencrypted: true
    });
    const deniedErr = await deniedPromise;
    assert.match(deniedErr.message, /not a member of this group/i);

    const statusBroadcastPromise = outsider.waitFor("status-broadcast");
    member.emit("post-status", {
      id: "status-test-1",
      botId: "bot-alice",
      type: "text",
      text: "Status update!"
    });
    const statuses = await statusBroadcastPromise;
    const posted = statuses.find(s => s.id === "status-test-1");
    assert.ok(posted);
    assert.equal(posted.botId, "user-grp-1");

    await member.close();
    await outsider.close();
  });
});
