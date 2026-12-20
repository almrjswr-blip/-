"use strict";
// Shared by both pages: talks to server.js on the same address.
async function portalRequest(path, options) {
    let response;
    try { response = await fetch(path, options); }
    catch (error) { throw new Error("السيرفر المحلي لا يعمل. شغّل START.bat."); }
    let body;
    try { body = await response.json(); }
    catch (error) { throw new Error("رد غير مفهوم من السيرفر (HTTP " + response.status + ")."); }
    if (!response.ok) throw Object.assign(new Error(body.error), { code: body.code, status: response.status });
    return body.data;
}
async function portalAction(name, input) {
    try {
        const data = await portalRequest("/api/action/" + name, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input || {})
        });
        return { data: data, error: null };
    } catch (error) {
        return { data: null, error: error };
    }
}
function portalLogout() { return portalRequest("/api/auth/logout", { method: "POST" }); }

// Reads the reason left in the address after a failed Discord login, then cleans the address.
function readLoginError() {
    const query = new URLSearchParams(window.location.search);
    const code = query.get("login_error");
    if (!code) return "";
    const id = query.get("discord_id") || "";
    const yourId = /^\d{17,20}$/.test(id) ? " معرّف حسابك: " + id : "";
    window.history.replaceState(null, "", window.location.pathname);
    return {
        not_configured: "ضع DISCORD_CLIENT_ID و DISCORD_CLIENT_SECRET في ملف .env ثم أعد تشغيل START.bat.",
        bad_secret: "الـ Client ID أو الـ Client Secret في ملف .env غير صحيح.",
        cancelled: "تم إلغاء الموافقة في Discord.",
        state_mismatch: "انتهت محاولة الدخول. اضغط الزر وحاول مرة أخرى.",
        bot_not_configured: "إعدادات البوت ناقصة، لذلك يدخل المالك فقط. إذا كنت المالك فضع معرّفك في OWNER_DISCORD_ID داخل ملف .env." + yourId,
        bot_rejected: "رفض Discord طلب البوت. تحقق من التوكن ومعرّف السيرفر ومن وجود البوت في السيرفر.",
        discord_unavailable: "تعذر الاتصال بـ Discord. حاول مرة أخرى.",
        not_in_server: "يجب أن تكون عضوًا في سيرفر Discord المطلوب.",
        role_missing: "لا تملك رتبة Discord المطلوبة لدخول البوابة.",
        not_linked: "حسابك غير مربوط بملف عضو. أرسل معرّفك إلى القيادة ليضيفوك." + yourId
    }[code] || "فشل تسجيل الدخول عبر Discord. راجع نافذة التشغيل لمعرفة السبب.";
}
