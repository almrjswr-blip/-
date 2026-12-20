"use strict";
// B4L portal server: pages, Discord login and API. Uses only what ships with Node.js 22.13 or newer.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { createHash, randomBytes, timingSafeEqual } = require("crypto");
const { spawn } = require("child_process");

const ENV_FILE = path.join(__dirname, ".env");
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const env = function (name) { return (process.env[name] || "").trim(); };
const { PortalError, actions, createOwner, get, iso, portalData, processSchedule, run, transaction } = require("./database");

const PORT = Number(env("PORT")) || 4000;
const BASE_URL = new URL(env("BASE_URL") || "http://localhost:" + PORT).origin;
const BASE_HOST = new URL(BASE_URL).host;
const REDIRECT_URI = BASE_URL + "/api/auth/discord/callback";
const SECURE = BASE_URL.startsWith("https:") ? "; Secure" : "";
const CLIENT_ID = env("DISCORD_CLIENT_ID");
const CLIENT_SECRET = env("DISCORD_CLIENT_SECRET");
const OWNER_ID = env("OWNER_DISCORD_ID");
const BOT_TOKEN = env("DISCORD_BOT_TOKEN");
const GUILD_ID = env("DISCORD_GUILD_ID");
const MANAGER_ROLE = env("DISCORD_MANAGER_ROLE_ID");
const MEMBER_ROLES = env("DISCORD_REQUIRED_ROLE_IDS").split(",").map(function (id) { return id.trim(); }).filter(Boolean);
const BOT_READY = Boolean(BOT_TOKEN && GUILD_ID && (MEMBER_ROLES.length || MANAGER_ROLE));
const DISCORD = "https://discord.com/api/v10";
const LOGIN_SECONDS = 7 * 24 * 60 * 60;
const ACCESS_MS = 5 * 60 * 1000;
const WARNING_ROLES = { 1: "1552728301829759066", 2: "1552728303704604743", 3: "1552728305512353824" };

// Only these files are public. Everything else, including .env and data/, stays private.
const PAGES = {
    "/": ["index.html", "text/html; charset=utf-8"],
    "/index.html": ["index.html", "text/html; charset=utf-8"],
    "/b4l.html": ["index.html", "text/html; charset=utf-8"],
    "/b4l-accounts.html": ["B4L-Accounts.html", "text/html; charset=utf-8"],
    "/portal-api.js": ["portal-api.js", "text/javascript; charset=utf-8"],
    "/1500x500.jpg": ["1500x500.jpg", "image/jpeg"]
};

const hash = function (value) { return createHash("sha256").update(value).digest("hex"); };
function cookie(req, name) {
    const found = (req.headers.cookie || "").split(";").map(function (part) { return part.trim(); })
        .find(function (part) { return part.startsWith(name + "="); });
    return found ? found.slice(name.length + 1) : "";
}
function cookieHeader(name, value, seconds, cookiePath) {
    return name + "=" + value + "; HttpOnly; SameSite=Lax; Path=" + cookiePath + "; Max-Age=" + seconds + SECURE;
}
function send(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
}
function redirect(res, location, cookies) {
    const headers = { Location: location, "Cache-Control": "no-store" };
    if (cookies) headers["Set-Cookie"] = cookies;
    res.writeHead(302, headers);
    res.end();
}
async function readBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new PortalError("حجم البيانات أكبر من المسموح.", 413);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
function discordFetch(url, options) {
    return fetch(url, Object.assign({ signal: AbortSignal.timeout(15000) }, options));
}

// ---- Live updates: open pages are told to reload their data after any change ----
const listeners = new Set();
function notifyPages() { listeners.forEach(function (res) { res.write("data: refresh\n\n"); }); }
setInterval(function () { listeners.forEach(function (res) { res.write(": ping\n\n"); }); }, 25000).unref();

// ---- Who may enter ----
// Returns { allowed, manager, reason }. Throws if Discord cannot give an answer.
async function checkDiscordAccess(discordUserId) {
    const isOwner = Boolean(OWNER_ID) && discordUserId === OWNER_ID;
    if (isOwner || !BOT_READY) return { allowed: isOwner, manager: false, reason: "bot_not_configured" };
    let response;
    try {
        response = await discordFetch(DISCORD + "/guilds/" + GUILD_ID + "/members/" + discordUserId,
            { headers: { Authorization: "Bot " + BOT_TOKEN } });
    } catch (error) {
        console.error("Discord role check failed:", error.message);
        throw new PortalError("تعذر الاتصال بـ Discord للتحقق من رتبتك.", 503, "discord_unavailable");
    }
    const body = await response.json().catch(function () { return {}; });
    // 10007 = not in the server. Any other 404 (such as an unknown server) is a settings problem.
    if (response.status === 404 && body.code === 10007) return { allowed: false, manager: false, reason: "not_in_server" };
    if (!response.ok || !Array.isArray(body.roles)) {
        console.error("Discord role check returned HTTP " + response.status + " code " + body.code +
            ". Check DISCORD_BOT_TOKEN, DISCORD_GUILD_ID and that the bot is in the server.");
        throw new PortalError("رفض Discord طلب البوت. تحقق من التوكن ومعرّف السيرفر ومن وجود البوت في السيرفر.", 503, "bot_rejected");
    }
    const manager = Boolean(MANAGER_ROLE) && body.roles.includes(MANAGER_ROLE);
    const allowed = manager || body.roles.some(function (role) { return MEMBER_ROLES.includes(role); });
    return { allowed: allowed, manager: manager, reason: "role_missing" };
}
function saveAccess(userId, access) {
    run("update profiles set discord_access_until = ?, discord_manager = ? where id = ?",
        access.allowed ? iso(Date.now() + ACCESS_MS) : null, access.allowed && access.manager ? 1 : 0, userId);
}
async function recheckAccess(profile) {
    const access = profile.discord_user_id ? await checkDiscordAccess(profile.discord_user_id) : { allowed: false };
    saveAccess(profile.id, access);
    if (!access.allowed) run("delete from logins where user_id = ?", profile.id);
}

const pendingChecks = new Map();
function findLogin(req) {
    const token = cookie(req, "b4l_login");
    return token && get("select p.* from logins l join profiles p on p.id = l.user_id where l.token_hash = ? and l.expires_at > ?",
        hash(token), iso());
}
async function currentMember(req) {
    const me = findLogin(req);
    if (!me) throw new PortalError("سجّل الدخول أولًا.", 401, "login_required");
    if (me.discord_access_until && Date.parse(me.discord_access_until) > Date.now()) return me;

    // The role is checked again every five minutes, once per member even if several requests arrive together.
    if (!pendingChecks.has(me.id)) {
        pendingChecks.set(me.id, recheckAccess(me).finally(function () { pendingChecks.delete(me.id); }));
    }
    await pendingChecks.get(me.id);
    const checked = findLogin(req);
    if (!checked) throw new PortalError("انتهى السماح بالدخول إلى البوابة. تحقق من رتبتك في Discord.", 401, "access_ended");
    return checked;
}

// ---- Discord login ----
function startLogin(res) {
    if (!CLIENT_ID || !CLIENT_SECRET) return redirect(res, "/?login_error=not_configured");
    const state = randomBytes(24).toString("hex");
    const query = new URLSearchParams({
        client_id: CLIENT_ID, response_type: "code", scope: "identify", redirect_uri: REDIRECT_URI, state: state
    });
    redirect(res, "https://discord.com/oauth2/authorize?" + query, [cookieHeader("b4l_state", state, 600, "/api/auth")]);
}

async function finishLogin(req, res, url) {
    const clearState = cookieHeader("b4l_state", "", 0, "/api/auth");
    const fail = function (code, discordUserId) {
        redirect(res, "/?login_error=" + code + (discordUserId ? "&discord_id=" + discordUserId : ""), [clearState]);
    };
    const expected = Buffer.from(cookie(req, "b4l_state"));
    const received = Buffer.from(url.searchParams.get("state") || "");
    if (!expected.length || expected.length !== received.length || !timingSafeEqual(expected, received)) return fail("state_mismatch");
    if (url.searchParams.get("error")) return fail("cancelled");
    const code = url.searchParams.get("code");
    if (!code) return fail("discord_failed");

    let user;
    try {
        const tokenResponse = await discordFetch(DISCORD + "/oauth2/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "authorization_code",
                code: code, redirect_uri: REDIRECT_URI
            }).toString()
        });
        const token = await tokenResponse.json();
        if (!tokenResponse.ok || !token.access_token) {
            console.error("Discord rejected the login: HTTP " + tokenResponse.status + " " + token.error);
            return fail(token.error === "invalid_client" ? "bad_secret" : "discord_failed");
        }
        const userResponse = await discordFetch(DISCORD + "/users/@me", { headers: { Authorization: "Bearer " + token.access_token } });
        user = await userResponse.json();
        if (!userResponse.ok || !/^\d{17,20}$/.test(user.id)) throw new Error("profile request returned HTTP " + userResponse.status);
    } catch (error) {
        console.error("Discord login failed:", error.message);
        return fail("discord_failed");
    }

    let access;
    try {
        access = await checkDiscordAccess(user.id);
    } catch (error) {
        if (error instanceof PortalError) return fail(error.code);
        throw error;
    }
    let profile = get("select * from profiles where discord_user_id = ?", user.id);
    if (!access.allowed) {
        if (profile) saveAccess(profile.id, access);
        return fail(access.reason, user.id);
    }
    if (!profile && user.id === OWNER_ID) profile = createOwner(user.id, String(user.global_name || user.username || "Owner"));
    if (!profile) return fail("not_linked", user.id);

    saveAccess(profile.id, access);
    const loginToken = randomBytes(32).toString("hex");
    run("insert into logins values (?, ?, ?)", hash(loginToken), profile.id, iso(Date.now() + LOGIN_SECONDS * 1000));
    redirect(res, "/", [clearState, cookieHeader("b4l_login", loginToken, LOGIN_SECONDS, "/")]);
}

// ---- Discord webhooks (optional). Each returns "" on success or a warning to show ----
async function postWebhook(url, body) {
    if (!url) return "رابط الـ Webhook غير مضبوط في ملف .env.";
    try {
        const response = await discordFetch(url, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
        });
        if (response.ok) return "";
        console.error("Discord webhook returned HTTP " + response.status);
        return "رفض Discord الرسالة (HTTP " + response.status + ").";
    } catch (error) {
        console.error("Discord webhook failed:", error.message);
        return "تعذر الوصول إلى Discord.";
    }
}
async function announceAdjustment(me, input) {
    const url = env("POINTS_ADJUSTMENT_WEBHOOK_URL");
    const target = get("select * from profiles where id = ?", input.userId);
    const name = function (profile) { return (profile.nickname || profile.fivem_name || profile.username).slice(0, 100); };
    const signed = function (value) { return (value > 0 ? "+" : "") + value; };
    const field = function (label, value) { return { name: label, value: value, inline: false }; };
    const userId = (input.discordUserId || "").trim();
    const role = WARNING_ROLES[input.strikesDelta] || "";
    let warning = await postWebhook(url, {
        embeds: [{
            title: "📋 تعديل إداري",
            color: 0x5865f2,
            fields: [
                field("👤 العضو", userId ? "<@" + userId + ">" : name(target)),
                field("🛡️ المنفّذ", name(me)),
                field("⭐ النقاط", signed(input.pointsDelta)),
                field("⏱️ الدقائق", signed(input.minutesDelta)),
                field("⚠️ الإنذارات", role ? "<@&" + role + ">" : signed(input.strikesDelta)),
                field("📝 السبب", input.reason.trim())
            ],
            timestamp: iso(),
            footer: { text: "B4L • سجل التعديلات" }
        }],
        allowed_mentions: { parse: [] }
    });
    if (warning) return { adjusted: true, webhookSent: false, warning: warning };
    if (!role && !userId) return { adjusted: true, webhookSent: true, mentionSent: true };
    warning = await postWebhook(url, {
        content: [role && "<@&" + role + ">", userId && "<@" + userId + ">"].filter(Boolean).join(" "),
        allowed_mentions: { parse: [], users: userId ? [userId] : [], roles: role ? [role] : [] }
    });
    return { adjusted: true, webhookSent: true, mentionSent: !warning, warning: warning };
}

// ---- API ----
function imageType(data) {
    if (data.length > 12) {
        if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
        if (data.toString("hex", 0, 8) === "89504e470d0a1a0a") return "image/png";
        if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
    }
    throw new PortalError("اختر صورة بصيغة JPG أو PNG أو WebP.");
}

async function handlePost(req, res, pathname) {
    // Other websites must not be able to act with a member's login.
    if (req.headers.origin !== BASE_URL) throw new PortalError("مصدر الطلب غير مسموح.", 403);
    if (pathname === "/api/auth/logout") {
        run("delete from logins where token_hash = ?", hash(cookie(req, "b4l_login")));
        res.setHeader("Set-Cookie", cookieHeader("b4l_login", "", 0, "/"));
        return send(res, 200, { data: true });
    }
    const me = await currentMember(req);
    if (pathname === "/api/avatar") {
        const image = await readBody(req, 2 * 1024 * 1024);
        run("insert or replace into avatars values (?, ?, ?, ?)", me.id, imageType(image), image, iso());
        notifyPages();
        return send(res, 200, { data: true });
    }
    const name = pathname.startsWith("/api/action/") ? pathname.slice("/api/action/".length) : "";
    if (!Object.hasOwn(actions, name)) throw new PortalError("غير موجود.", 404);
    const raw = await readBody(req, 256 * 1024);
    let input;
    try { input = JSON.parse(raw.toString("utf8")); }
    catch (error) { throw new PortalError("طلب غير صالح."); }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new PortalError("طلب غير صالح.");

    let data = transaction(function () { return actions[name](me, input); });
    notifyPages();
    if (name === "points_adjustment") data = await announceAdjustment(me, input);
    if (name === "emergency") {
        data.warning = await postWebhook(env("DISCORD_WEBHOOK_URL"),
            { content: "@everyone " + input.message.trim(), allowed_mentions: { parse: ["everyone"] } });
    }
    send(res, 200, { data: data });
}

async function handleGet(req, res, url) {
    const pathname = url.pathname;
    if (pathname === "/api/auth/discord") return startLogin(res);
    if (pathname === "/api/auth/discord/callback") return finishLogin(req, res, url);
    if (pathname === "/api/portal") return send(res, 200, { data: portalData(await currentMember(req)) });
    if (pathname === "/api/events") {
        await currentMember(req);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.write(": connected\n\n");
        listeners.add(res);
        res.on("close", function () { listeners.delete(res); });
        return;
    }
    if (pathname.startsWith("/api/avatar/")) {
        await currentMember(req);
        const avatar = get("select mime, data from avatars where user_id = ?", pathname.slice("/api/avatar/".length));
        if (!avatar) throw new PortalError("لا توجد صورة.", 404);
        res.writeHead(200, { "Content-Type": avatar.mime, "Cache-Control": "private, max-age=3600" });
        return res.end(avatar.data);
    }
    const page = PAGES[pathname.toLowerCase()];
    if (!page) throw new PortalError("غير موجود.", 404);
    const content = await fs.promises.readFile(path.join(__dirname, page[0]));
    res.writeHead(200, { "Content-Type": page[1], "Cache-Control": "no-cache" });
    res.end(content);
}

const server = http.createServer(async function (req, res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    try {
        if (req.headers.host !== BASE_HOST) {
            // Login cookies belong to one address, so 127.0.0.1 is sent to localhost.
            if (req.method === "GET" && req.headers.host === "127.0.0.1:" + PORT) return redirect(res, BASE_URL + "/");
            throw new PortalError("عنوان غير مسموح.", 403);
        }
        const url = new URL(req.url, BASE_URL);
        if (req.method === "GET") await handleGet(req, res, url);
        else if (req.method === "POST") await handlePost(req, res, url.pathname);
        else throw new PortalError("غير مسموح.", 405);
    } catch (error) {
        const known = error instanceof PortalError;
        if (!known) console.error(error);
        if (res.headersSent) return res.destroy();
        send(res, known ? error.status : 500, {
            error: known ? error.message : "خطأ في السيرفر. راجع نافذة التشغيل.",
            code: known ? error.code : "server_error"
        });
    }
});

function tick() {
    try { if (processSchedule()) notifyPages(); }
    catch (error) { console.error("Scheduled check failed:", error); }
}
server.on("error", function (error) {
    if (error.code === "EADDRINUSE") {
        console.error("\nPort " + PORT + " is already in use. The portal may already be running in another window.");
        console.error("Close that window, then run START.bat again.\n");
    } else {
        console.error(error.message);
    }
    process.exit(1);
});
server.listen(PORT, "127.0.0.1", function () {
    console.log("\nB4L portal:        " + BASE_URL);
    console.log("Discord Redirect:  " + REDIRECT_URI + "\n");
    [["DISCORD_CLIENT_ID", CLIENT_ID], ["DISCORD_CLIENT_SECRET", CLIENT_SECRET], ["OWNER_DISCORD_ID", OWNER_ID]].forEach(function (item) {
        if (!item[1]) console.log("MISSING in .env: " + item[0]);
    });
    if (!BOT_READY) console.log("Bot settings are incomplete: only the owner can log in.");
    console.log("Keep this window open. Press Ctrl+C to stop.\n");
    tick();
    setInterval(tick, 20000);
    if (process.argv.includes("--open")) spawn("cmd", ["/c", "start", "", BASE_URL + "/"], { stdio: "ignore", windowsHide: true });
});
