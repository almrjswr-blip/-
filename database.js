"use strict";
// Local SQLite database and the portal's rules (sessions, points, members).
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, "portal.db"));

const RANKS = ["زعيم", "نائب", "مشرف", "عضو", "مستجد"];
const LEADER_RANKS = ["زعيم", "نائب", "مشرف"];
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

db.exec(`
pragma foreign_keys = on;
create table if not exists profiles (
    id text primary key,
    username text not null unique,
    nickname text not null default '',
    discord_user_id text unique,
    discord_manager integer not null default 0,
    discord_access_until text,
    rank text not null,
    fivem_name text not null default '',
    discord_name text not null default '',
    points real not null default 0,
    total_minutes integer not null default 0,
    strikes integer not null default 0,
    created_at text not null
);
create table if not exists avatars (
    user_id text primary key references profiles(id) on delete cascade,
    mime text not null, data blob not null, updated_at text not null
);
create table if not exists logins (
    token_hash text primary key,
    user_id text not null references profiles(id) on delete cascade,
    expires_at text not null
);
create table if not exists settings (
    singleton integer primary key check (singleton = 1),
    rules text not null, restart_times text not null, updated_at text not null
);
create table if not exists sessions (
    id text primary key,
    user_id text not null references profiles(id) on delete cascade,
    mode text not null, expected_hours integer,
    started_at text not null, deadline text not null, ended_at text,
    status text not null default 'active',
    elapsed_minutes integer not null default 0, points_awarded real not null default 0,
    scenario_note text not null default '',
    afk_challenge_at text, afk_deadline text, afk_verified_at text
);
create unique index if not exists one_active_session on sessions (user_id) where ended_at is null;
create table if not exists announcements (
    id text primary key, author_id text not null references profiles(id), body text not null, created_at text not null
);
create table if not exists messages (
    id text primary key, sender_id text not null references profiles(id),
    recipient_id text references profiles(id), body text not null, created_at text not null
);
create table if not exists activity_log (
    id integer primary key autoincrement, user_id text not null references profiles(id),
    actor_id text references profiles(id), event_type text not null,
    reason text not null default '', details text not null default '{}', created_at text not null
);
create table if not exists emergency_alerts (
    id text primary key, author_id text not null references profiles(id), body text not null, created_at text not null
);
create table if not exists processed_restarts (
    restart_date text not null, restart_time text not null, primary key (restart_date, restart_time)
);
`);

const iso = function (ms) { return new Date(ms === undefined ? Date.now() : ms).toISOString(); };
const get = function (sql, ...args) { return db.prepare(sql).get(...args); };
const all = function (sql, ...args) { return db.prepare(sql).all(...args); };
const run = function (sql, ...args) { return db.prepare(sql).run(...args); };

if (!get("select 1 from settings")) {
    run("insert into settings values (1, ?, '[]', ?)", JSON.stringify([
        "احترام جميع أعضاء العصابة والالتزام بتوجيهات القيادة.",
        "الالتزام بقواعد لعب الأدوار (RP) وقوانين سيرفر Respect RP.",
        "يُمنع استغلال الثغرات أو استخدام معلومات من خارج سياق الشخصية.",
        "يجب تسجيل الخروج عند مغادرة السيرفر لتسجيل الوقت والنقاط بشكل صحيح.",
        "تُراجع المخالفات من القيادة وتُطبق العقوبات بحسب شدتها."
    ]), iso());
}

// An error whose message is safe and useful to show to the member.
class PortalError extends Error {
    constructor(message, status, code) {
        super(message);
        this.status = status || 400;
        this.code = code || "invalid";
    }
}

function transaction(work) {
    db.exec("begin immediate");
    try {
        const result = work();
        db.exec("commit");
        return result;
    } catch (error) {
        db.exec("rollback");
        throw error;
    }
}

function text(value, max, label) {
    const raw = value == null ? "" : value;
    if (typeof raw !== "string") throw new PortalError(label + ": قيمة غير صالحة.");
    const clean = raw.trim();
    if (clean.length > max) throw new PortalError(label + ": الحد الأقصى " + max + " حرف.");
    return clean;
}
function requiredText(value, max, label) {
    const clean = text(value, max, label);
    if (!clean) throw new PortalError(label + ": هذا الحقل مطلوب.");
    return clean;
}
function discordId(value) {
    const clean = text(value, 20, "معرّف Discord");
    if (clean && !/^\d{17,20}$/.test(clean)) throw new PortalError("معرّف Discord يجب أن يكون من 17 إلى 20 رقمًا.");
    return clean || null;
}
function validRank(value) {
    if (!RANKS.includes(value)) throw new PortalError("الرتبة غير صالحة.");
    return value;
}
function isLeader(profile) { return Boolean(profile.discord_manager) || LEADER_RANKS.includes(profile.rank); }
function requireLeader(profile) {
    if (!isLeader(profile)) throw new PortalError("هذه العملية للقيادة فقط.", 403, "leader_required");
}
function findProfile(id) {
    const profile = typeof id === "string" ? get("select * from profiles where id = ?", id) : null;
    if (!profile) throw new PortalError("العضو غير موجود.", 404);
    return profile;
}
function ensureDiscordIdFree(id, exceptUserId) {
    const used = id && get("select id from profiles where discord_user_id = ?", id);
    if (used && used.id !== exceptUserId) throw new PortalError("معرّف Discord هذا مربوط بعضو آخر.");
}
function log(userId, actorId, type, reason, details) {
    run("insert into activity_log (user_id, actor_id, event_type, reason, details, created_at) values (?, ?, ?, ?, ?, ?)",
        userId, actorId, type, reason || "", JSON.stringify(details || {}), iso());
}

function insertProfile(fields) {
    const id = randomUUID();
    run(`insert into profiles (id, username, nickname, discord_user_id, rank, fivem_name, discord_name, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`, id, fields.username, fields.nickname || "", fields.discordUserId,
        fields.rank, fields.fivemName || "", fields.discordName || "", iso());
    return id;
}
function createOwner(discordUserId, discordName) {
    const username = get("select 1 from profiles where username = 'owner'") ? "owner" + discordUserId : "owner";
    const name = discordName.slice(0, 100);
    return findProfile(insertProfile({ username: username, nickname: name, discordUserId: discordUserId, rank: "زعيم", discordName: name }));
}

function activeSession(userId) { return get("select * from sessions where user_id = ? and ended_at is null", userId); }
function finishSession(session, requestedReason, note, closedAt, actorId) {
    const now = Date.now();
    const deadline = Date.parse(session.deadline);
    const afkDeadline = session.afk_deadline ? Date.parse(session.afk_deadline) : null;
    let reason = requestedReason;
    let end = closedAt === undefined ? now : closedAt;
    if (reason === "manual" && afkDeadline !== null && afkDeadline <= now) {
        reason = "afk_timeout";
        end = afkDeadline;
    } else if ((reason === "manual" || reason === "restart") && deadline <= now) {
        reason = "forgot_logout";
        end = deadline;
    }
    if (reason === "manual" && session.mode === "scenario" && !note) {
        throw new PortalError("اكتب تفاصيل السيناريو واسم القائد المسؤول.");
    }
    const minutes = Math.max(0, Math.floor((end - Date.parse(session.started_at)) / MINUTE));
    let points = 0;
    if (reason === "manual" || reason === "restart") points = minutes / 60;
    if (reason === "manual" && session.mode === "scenario") points += 5;
    const status = reason === "manual" ? "checked_out" : reason;
    run("update sessions set ended_at = ?, status = ?, elapsed_minutes = ?, points_awarded = ?, scenario_note = ? where id = ?",
        iso(end), status, minutes, points, session.mode === "scenario" ? note : "", session.id);
    run("update profiles set total_minutes = total_minutes + ?, points = points + ? where id = ?", minutes, points, session.user_id);
    log(session.user_id, actorId, "check_out", status,
        { session_id: session.id, minutes: minutes, points: points, scenario_note: note });
    return { status: status, minutes: minutes, points: points };
}

// Every action a member can send to POST /api/action/<name>.
const actions = {
    check_in(me, input) {
        const normal = input.p_mode === "normal" && [1, 2, 3].includes(input.p_expected_hours);
        const scenario = input.p_mode === "scenario" && input.p_expected_hours == null;
        if (!normal && !scenario) throw new PortalError("نوع الجلسة أو مدتها غير صالحة.");
        if (activeSession(me.id)) throw new PortalError("لديك جلسة نشطة بالفعل.");
        const hours = normal ? input.p_expected_hours : null;
        const now = Date.now();
        const id = randomUUID();
        run("insert into sessions (id, user_id, mode, expected_hours, started_at, deadline) values (?, ?, ?, ?, ?, ?)",
            id, me.id, input.p_mode, hours, iso(now), iso(now + (normal ? hours + 1 : 6) * HOUR));
        log(me.id, me.id, "check_in", "", { mode: input.p_mode, expected_hours: hours });
        return id;
    },
    check_out(me, input) {
        const session = activeSession(me.id);
        if (!session) throw new PortalError("لا توجد جلسة نشطة.");
        return finishSession(session, "manual", text(input.p_scenario_note, 4000, "تفاصيل السيناريو"), undefined, me.id);
    },
    confirm_afk(me, input) {
        const session = activeSession(me.id);
        if (!session || !session.afk_deadline) throw new PortalError("لا يوجد تأكيد تواجد مطلوب.");
        if (Date.parse(session.afk_deadline) <= Date.now()) throw new PortalError("انتهت مهلة تأكيد التواجد.");
        if (input.p_phrase !== "انا لسه موجود") throw new PortalError("العبارة غير مطابقة.");
        run("update sessions set afk_verified_at = ?, afk_deadline = null where id = ?", iso(), session.id);
        log(me.id, me.id, "afk_confirmed", "", { session_id: session.id });
        return true;
    },
    send_message(me, input) {
        const body = requiredText(input.p_body, 4000, "الرسالة");
        const recipient = input.p_recipient_id == null ? null : findProfile(input.p_recipient_id).id;
        if (recipient === me.id) throw new PortalError("لا يمكنك مراسلة نفسك.");
        run("insert into messages values (?, ?, ?, ?, ?)", randomUUID(), me.id, recipient, body, iso());
        return true;
    },
    admin_post_announcement(me, input) {
        requireLeader(me);
        run("insert into announcements values (?, ?, ?, ?)", randomUUID(), me.id, requiredText(input.p_body, 4000, "الإعلان"), iso());
        return true;
    },
    admin_update_settings(me, input) {
        requireLeader(me);
        const rules = input.p_rules;
        const times = input.p_restart_times || [];
        if (!Array.isArray(rules) || !rules.length || !rules.every(function (rule) { return typeof rule === "string" && rule.trim(); })) {
            throw new PortalError("أضف بندًا واحدًا على الأقل للقوانين.");
        }
        if (!Array.isArray(times) || !times.every(function (time) { return typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time); })) {
            throw new PortalError("أوقات الريستارت يجب أن تكون بصيغة HH:MM.");
        }
        run("update settings set rules = ?, restart_times = ?, updated_at = ?", JSON.stringify(rules), JSON.stringify(times), iso());
        return true;
    },
    create_member(me, input) {
        requireLeader(me);
        const username = text(input.username, 30, "اسم المستخدم").toLowerCase();
        if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw new PortalError("اسم المستخدم من 3 إلى 30 حرفًا إنجليزيًا أو رقمًا.");
        if (get("select 1 from profiles where username = ?", username)) throw new PortalError("اسم المستخدم مستعمل.");
        const discord = discordId(input.discord_user_id);
        if (!discord) throw new PortalError("معرّف Discord مطلوب حتى يستطيع العضو الدخول.");
        ensureDiscordIdFree(discord);
        const id = insertProfile({
            username: username, nickname: text(input.nickname, 100, "اللقب"), discordUserId: discord, rank: validRank(input.rank),
            fivemName: text(input.fivem_name, 100, "اسم FiveM"), discordName: text(input.discord_name, 100, "اسم Discord")
        });
        log(id, me.id, "admin_member_created", "", { username: username, rank: input.rank });
        return id;
    },
    admin_update_member(me, input) {
        requireLeader(me);
        const target = findProfile(input.p_user_id);
        const discord = discordId(input.p_discord_user_id);
        ensureDiscordIdFree(discord, target.id);
        const nickname = text(input.p_nickname, 100, "اللقب");
        run("update profiles set rank = ?, nickname = ?, fivem_name = ?, discord_name = ?, discord_user_id = ? where id = ?",
            validRank(input.p_rank), nickname, text(input.p_fivem_name, 100, "اسم FiveM"),
            text(input.p_discord_name, 100, "اسم Discord"), discord, target.id);
        if (discord !== target.discord_user_id) {
            // The profile now belongs to another Discord account, so old logins must not keep working.
            run("delete from logins where user_id = ?", target.id);
            run("update profiles set discord_access_until = null, discord_manager = 0 where id = ?", target.id);
        }
        log(target.id, me.id, "admin_profile_update", "", { rank: input.p_rank, nickname: nickname, discord_user_id: discord });
        return true;
    },
    points_adjustment(me, input) {
        requireLeader(me);
        const target = findProfile(input.userId);
        const points = input.pointsDelta;
        const minutes = input.minutesDelta;
        const strikes = input.strikesDelta;
        if (!Number.isFinite(points) || !Number.isInteger(minutes) || !Number.isInteger(strikes) || (!points && !minutes && !strikes)) {
            throw new PortalError("أدخل تعديلًا صالحًا.");
        }
        const reason = requiredText(input.reason, 500, "السبب");
        discordId(input.discordUserId);
        run(`update profiles set points = max(0, points + ?), total_minutes = max(0, total_minutes + ?),
             strikes = min(3, max(0, strikes + ?)) where id = ?`, points, minutes, strikes, target.id);
        const after = findProfile(target.id);
        log(target.id, me.id, "admin_adjustment", reason, {
            points: points, minutes: minutes, strikes: strikes,
            result_points: after.points, result_minutes: after.total_minutes, result_strikes: after.strikes
        });
        return { adjusted: true };
    },
    emergency(me, input) {
        requireLeader(me);
        const id = randomUUID();
        run("insert into emergency_alerts values (?, ?, ?, ?)", id, me.id, requiredText(input.message, 1500, "رسالة الاستدعاء"), iso());
        return { alertId: id };
    }
};

function portalData(me) {
    const settings = get("select * from settings");
    const profiles = all(`select p.id, p.username, p.nickname, p.discord_manager, p.rank, p.fivem_name, p.discord_name,
        p.discord_user_id, p.points, p.total_minutes, p.strikes, a.updated_at as avatar_at,
        exists (select 1 from sessions s where s.user_id = p.id and s.ended_at is null) as is_online
        from profiles p left join avatars a on a.user_id = p.id order by p.rank`).map(function (row) {
        const avatarAt = row.avatar_at;
        delete row.avatar_at;
        return Object.assign(row, {
            discord_manager: Boolean(row.discord_manager),
            is_online: Boolean(row.is_online),
            avatar_url: avatarAt ? "/api/avatar/" + row.id + "?v=" + Date.parse(avatarAt) : ""
        });
    });
    const activity = isLeader(me)
        ? all("select * from activity_log order by id desc limit 150")
        : all("select * from activity_log where user_id = ? order by id desc limit 150", me.id);
    return {
        me: me.id,
        profiles: profiles,
        settings: { rules: JSON.parse(settings.rules), restart_times: JSON.parse(settings.restart_times) },
        announcements: all("select * from announcements order by created_at desc limit 50"),
        messages: all(`select * from messages where recipient_id is null or sender_id = ? or recipient_id = ?
                       order by created_at desc limit 100`, me.id, me.id).reverse(),
        activity: activity.map(function (row) { return Object.assign(row, { details: JSON.parse(row.details) }); }),
        session: activeSession(me.id) || null,
        emergency: get("select * from emergency_alerts where created_at >= ? order by created_at desc limit 1",
            iso(Date.now() - 10 * MINUTE)) || null
    };
}

// Runs a few times a minute: presence checks, expired sessions and daily restarts. Returns true if anything changed.
function processSchedule() {
    return transaction(function () {
        const date = new Date();
        const now = date.getTime();
        const two = function (value) { return String(value).padStart(2, "0"); };
        const time = two(date.getHours()) + ":" + two(date.getMinutes());
        const day = date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate());
        let restartAt = null;
        if (JSON.parse(get("select restart_times from settings").restart_times).includes(time) &&
            run("insert or ignore into processed_restarts values (?, ?)", day, time).changes) {
            restartAt = Math.floor(now / MINUTE) * MINUTE;
        }
        let changed = run(`update sessions set afk_challenge_at = ?, afk_deadline = ?
            where ended_at is null and mode = 'scenario' and afk_verified_at is null and afk_challenge_at is null and started_at <= ?`,
            iso(now), iso(now + 15 * MINUTE), iso(now - 5 * HOUR)).changes > 0;
        all("select * from sessions where ended_at is null").forEach(function (session) {
            const deadline = Date.parse(session.deadline);
            const afk = session.afk_deadline ? Date.parse(session.afk_deadline) : null;
            if (restartAt !== null && Date.parse(session.started_at) <= restartAt && deadline > now && (afk === null || afk > now)) {
                finishSession(session, "restart", "", restartAt, null);
            } else if (afk !== null && afk <= now) {
                finishSession(session, "afk_timeout", "", afk, null);
            } else if (deadline <= now) {
                finishSession(session, "forgot_logout", "", deadline, null);
            } else {
                return;
            }
            changed = true;
        });
        run("delete from logins where expires_at <= ?", iso(now));
        return changed;
    });
}

module.exports = { PortalError, actions, createOwner, get, iso, portalData, processSchedule, run, transaction };
