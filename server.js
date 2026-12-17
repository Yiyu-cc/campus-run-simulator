const http = require("http");
const { execSync, exec, execFile, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.CAMPUS_HOST || "127.0.0.1";
const OPEN_BROWSER = process.env.CAMPUS_NO_BROWSER !== "1";
const UPDATE_INTERVAL = 1000;
const PUBLIC_DIR = path.join(__dirname, "public");

// MuMu 的安装盘符 / 目录 / ADB 端口每台电脑可能不一样：启动时自动发现，也可以用环境变量覆盖
let MUMU_CLI = "D:\\MuMuPlayer\\nx_main\\mumu-cli.exe";
let MUMU_ADB = "D:\\MuMuPlayer\\nx_main\\adb.exe";
let MUMU_SOURCE = "";
let VM_INDEX = "0";
let ADB_SERIAL = process.env.MUMU_ADB_SERIAL || "127.0.0.1:16384";
let connected = false;
let deviceName = null, devicePlatform = null;
// MuMu GPS calibration offsets
const CALIB_LAT = 0.0040;
const CALIB_LON = 0.0107;
const CODON_PKG = "com.codoon.gps";
const CODON_DB = "/data/data/com.codoon.gps/databases/Sports.db";
// 实测（2026-12）：配速快于 2'30"/km（24 km/h）时，咕咚会大幅抽稀轨迹点（12~24 秒才记 1 个点），
// 轨迹会变成折线、里程只记到约 60%；<=24 km/h 时采样正常。注入间隔（1s / 500ms）不影响结果。
const CODON_SAFE_KMH = 24;


/* ---------------- MuMu 自动发现：安装路径 / ADB 端口 / 实例 ---------------- */
function _isFile(p) {
    try { return !!p && fs.statSync(p).isFile(); } catch (e) { return false; }
}

// 看某个目录（或它的 nx_main 子目录）里有没有 mumu-cli.exe
function _mumuIn(dir) {
    var dirs = [dir, path.join(dir, "nx_main")];
    for (var i = 0; i < dirs.length; i++) {
        var cli = path.join(dirs[i], "mumu-cli.exe");
        if (_isFile(cli)) {
            var adb = path.join(dirs[i], "adb.exe");
            if (!_isFile(adb)) adb = cli.replace(/mumu-cli\.exe$/i, "adb.exe");
            return { dir: dirs[i], cli: cli, adb: adb };
        }
    }
    return null;
}

// 在一个目录里往下找：本层 → 直接子目录 → 名字像 MuMu / Netease 的孙目录
function _scanDirForMuMu(dir) {
    var hit = _mumuIn(dir);
    if (hit) return hit;
    var entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
    for (var i = 0; i < entries.length; i++) {
        if (!entries[i].isDirectory()) continue;
        var child = path.join(dir, entries[i].name);
        var h = _mumuIn(child);
        if (h) return h;
        if (/mumu|netease|网易/i.test(entries[i].name)) {
            var subs;
            try { subs = fs.readdirSync(child, { withFileTypes: true }); } catch (e2) { continue; }
            for (var k = 0; k < subs.length; k++) {
                if (!subs[k].isDirectory()) continue;
                var h2 = _mumuIn(path.join(child, subs[k].name));
                if (h2) return h2;
            }
        }
    }
    return null;
}

// 模拟器 / MuMu 后台服务正在运行时，直接从进程的可执行文件路径推出安装目录
function _mumuFromProcess() {
    try {
        var ps = "Get-CimInstance Win32_Process -Filter \"Name like 'MuMu%'\" | Select-Object -First 1 -ExpandProperty ExecutablePath";
        var out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps],
            { encoding: "utf8", timeout: 12000, windowsHide: true });
        var exe = String(out || "").trim().split(/\r?\n/)[0];
        if (exe && _isFile(exe)) {
            var d = path.dirname(exe);
            var hit = _mumuIn(d) || _mumuIn(path.dirname(d));
            if (hit) { hit.source = "运行中的 MuMu 进程"; return hit; }
        }
    } catch (e) {}
    return null;
}

// 依次尝试：环境变量 → 常见安装位置 → 运行中的 MuMu 进程 → 各盘符自动扫描
function detectMuMu() {
    if (process.env.MUMU_CLI && _isFile(process.env.MUMU_CLI)) {
        var d = path.dirname(process.env.MUMU_CLI);
        var a = process.env.MUMU_ADB && _isFile(process.env.MUMU_ADB) ? process.env.MUMU_ADB : path.join(d, "adb.exe");
        return { dir: d, cli: process.env.MUMU_CLI, adb: a, source: "环境变量 MUMU_CLI" };
    }
    if (process.env.MUMU_HOME) {
        var h = _mumuIn(process.env.MUMU_HOME);
        if (h) { h.source = "环境变量 MUMU_HOME"; return h; }
    }
    var guess = [
        "D:\\MuMuPlayer", "C:\\MuMuPlayer", "E:\\MuMuPlayer", "F:\\MuMuPlayer",
        "C:\\Program Files\\Netease\\MuMuPlayer", "C:\\Program Files (x86)\\Netease\\MuMuPlayer",
        "C:\\Program Files\\Netease\\MuMuPlayer-12.0", "C:\\Program Files (x86)\\Netease\\MuMuPlayer-12.0",
        "D:\\Program Files\\Netease\\MuMuPlayer", "C:\\Program Files\\MuMuPlayer"
    ];
    for (var i = 0; i < guess.length; i++) {
        var g = _mumuIn(guess[i]);
        if (g) { g.source = "常见安装位置"; return g; }
    }
    var fromProc = _mumuFromProcess();
    if (fromProc) return fromProc;
    for (var c = 67; c <= 90; c++) {                    // C: ~ Z:
        var root = String.fromCharCode(c) + ":\\";
        var entries;
        try { if (!fs.existsSync(root)) continue; entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
        for (var k = 0; k < entries.length; k++) {
            if (!entries[k].isDirectory()) continue;
            var hit = _scanDirForMuMu(path.join(root, entries[k].name));
            if (hit) { hit.source = "自动扫描 " + root; return hit; }
        }
    }
    return null;
}

function initMuMuPaths() {
    var f = detectMuMu();
    if (f) {
        MUMU_CLI = f.cli;
        MUMU_ADB = f.adb;
        MUMU_SOURCE = f.source || "自动发现";
    }
}

// 读出 mumu-cli info 的所有实例，优先选已经在运行的那台（多开时也能连上）
function _pickMuMuInstance() {
    var raw = execFileSync(MUMU_CLI, ["info", "--vmindex", "all"], { encoding: "utf8", timeout: 8000 });
    var j = JSON.parse(raw);
    var list = [];
    if (Array.isArray(j)) {
        j.forEach(function (x, i) { if (x && typeof x === "object") list.push({ idx: String(x.index !== undefined ? x.index : i), info: x }); });
    } else if (j && typeof j === "object") {
        if (j.player_state) list.push({ idx: String(j.index !== undefined ? j.index : VM_INDEX), info: j });
        else Object.keys(j).forEach(function (k) {
            if (j[k] && typeof j[k] === "object") list.push({ idx: String(j[k].index !== undefined ? j[k].index : k), info: j[k] });
        });
    }
    var started = list.filter(function (x) { return x.info.player_state === "start_finished"; });
    started.sort(function (a, b) { return Number(a.idx) - Number(b.idx); });
    if (started.length) return started[0];
    if (!list.length) return null;
    for (var i = 0; i < list.length; i++) if (String(list[i].idx) === String(VM_INDEX)) return list[i];
    return list[0];
}

function connectDevice(quiet) {
    var wasConnected = connected;
    var wasName = deviceName;
    if (!_isFile(MUMU_CLI)) {
        if (!quiet || wasConnected) log("ERROR", "找不到 mumu-cli.exe：本工具需要新版 MuMu 模拟器（安装目录 nx_main 里带 mumu-cli.exe）。已自动搜索各盘符，如装在非常规位置请设环境变量 MUMU_HOME 指向 MuMu 安装目录后重启服务");
    } else {
        try {
            var picked = _pickMuMuInstance();
            var info = picked ? picked.info : null;
            if (info && info.player_state === "start_finished") {
                VM_INDEX = String(picked.idx);
                // 端口用 mumu-cli 返回的 adb_host_ip / adb_port（不同电脑、多开实例端口可能不是 16384）
                if (info.adb_host_ip && info.adb_port) ADB_SERIAL = String(info.adb_host_ip) + ":" + Number(info.adb_port);
                try {
                    execFileSync(MUMU_ADB, ["connect", ADB_SERIAL], { encoding: "utf8", timeout: 8000 });
                } catch (eAdb) {
                    log("WARN", "adb connect " + ADB_SERIAL + " 失败: " + String((eAdb && eAdb.message) || eAdb).split("\n")[0]);
                }
                connected = true;
                deviceName = info.name || "MuMu";
                devicePlatform = "Android " + (info.android_version || "?");
                if (!wasConnected) {
                    broadcast({ type: "connection", connected: true, device: deviceName, platform: devicePlatform });
                    log("INFO", "已连接MuMu: " + deviceName + " (" + devicePlatform + "，实例 #" + VM_INDEX + "，ADB " + ADB_SERIAL + ")");
                }
                return true;
            }
            if (!quiet) log("WARN", "MuMu 未处于运行状态（player_state=" + (info ? info.player_state : "unknown") + "），请先启动模拟器");
        } catch (e) {
            if (!quiet || wasConnected) log("ERROR", "读取 MuMu 状态失败: " + String((e && e.message) || e).split("\n")[0] + "（mumu-cli: " + MUMU_CLI + "）");
        }
    }
    connected = false;
    deviceName = null;
    devicePlatform = null;
    if (wasConnected || wasName) {
        broadcast({ type: "connection", connected: false });
        log("WARN", "与 MuMu 的连接已断开");
    }
    return false;
}

// GCJ-02 to WGS-84 converter (iterative method)
function gcj02ToWgs84(gcjLat, gcjLon) {
    const PI = Math.PI;
    const a = 6378245.0;
    const ee = 0.00669342162296594323;

    function transformLat(x, y) {
        var ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
        ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
        ret += (20.0 * Math.sin(y * PI) + 40.0 * Math.sin(y / 3.0 * PI)) * 2.0 / 3.0;
        ret += (160.0 * Math.sin(y / 12.0 * PI) + 320 * Math.sin(y * PI / 30.0)) * 2.0 / 3.0;
        return ret;
    }

    function transformLon(x, y) {
        var ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
        ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
        ret += (20.0 * Math.sin(x * PI) + 40.0 * Math.sin(x / 3.0 * PI)) * 2.0 / 3.0;
        ret += (150.0 * Math.sin(x / 12.0 * PI) + 300.0 * Math.sin(x / 30.0 * PI)) * 2.0 / 3.0;
        return ret;
    }

    var wgsLat = gcjLat;
    var wgsLon = gcjLon;
    for (var i = 0; i < 5; i++) {
        var dLat = transformLat(wgsLon - 105.0, wgsLat - 35.0);
        var dLon = transformLon(wgsLon - 105.0, wgsLat - 35.0);
        var radLat = wgsLat / 180.0 * PI;
        var magic = Math.sin(radLat);
        magic = 1 - ee * magic * magic;
        var sqrtMagic = Math.sqrt(magic);
        dLat = (dLat * 180.0) / ((a * (1 - ee)) / (magic * sqrtMagic) * PI);
        dLon = (dLon * 180.0) / (a / sqrtMagic * Math.cos(radLat) * PI);
        wgsLat = gcjLat - dLat;
        wgsLon = gcjLon - dLon;
    }
    return { lat: wgsLat, lon: wgsLon };
}


// 异步注入: mumu-cli 单次调用可能要几百毫秒，用同步调用会卡住整个事件循环（SSE 推送、页面都跟着顿）
let gpsBusy = false, gpsFailCount = 0, gpsLastWarn = 0, gpsOkCount = 0;
function injectGPS(lat, lon, done) {
    if (!isFinite(lat) || !isFinite(lon)) { if (typeof done === "function") done(false); return; }
    if (gpsBusy) {                      // 上一条还没回来，这一帧直接丢掉，避免排队堆积
        if (typeof done === "function") done(false);
        return;
    }
    gpsBusy = true;
    execFile(MUMU_CLI, [
        "control", "--vmindex", String(VM_INDEX), "tool", "location",
        "--longitude", String(lon), "--latitude", String(lat)
    ], { timeout: 5000, windowsHide: true }, function (err) {
        gpsBusy = false;
        if (err) {
            gpsFailCount++;
            var now = Date.now();
            if (now - gpsLastWarn > 15000) {   // 失败别刷屏，15 秒最多提示一次
                gpsLastWarn = now;
                log("WARN", "GPS 注入失败（累计 " + gpsFailCount + " 次）: " + (err.killed ? "命令超时" : String(err.message || "").split("\n")[0]));
            }
        } else {
            if (gpsFailCount > 0) log("INFO", "GPS 注入已恢复");
            gpsFailCount = 0;
            gpsOkCount++;
        }
        if (typeof done === "function") done(!err);
    });
}

// ============ 咕咚本地记录修改 ============
function adbShellArgs(args) {
    return execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "shell"].concat(args), { encoding: "utf8", timeout: 10000 }).trim();
}

function sqliteQuery(sql) {
    const out = execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "shell", "/system/bin/sqlite3 -json " + CODON_DB + " " + JSON.stringify(sql)], { encoding: "utf8", timeout: 10000 }).trim();
    return out || "[]";
}

function sqliteExec(sql) {
    return execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "shell", "/system/bin/sqlite3 " + CODON_DB + " " + JSON.stringify(sql)], { encoding: "utf8", timeout: 10000 }).trim();
}

function patchCheatchecking(sportId, totalSteps) {
    try {
        const rows = JSON.parse(sqliteQuery("SELECT rowid AS rid FROM cheatchecking WHERE sportsid=" + sportId + " ORDER BY rid;"));
        if (!rows || !rows.length) return;
        const n = rows.length;
        const base = Math.floor(totalSteps / n);
        let remain = totalSteps - base * n;
        for (let i = 0; i < n; i++) {
            const stepVal = i === n - 1 ? base + remain : base;
            sqliteExec("UPDATE cheatchecking SET steps=" + stepVal + ", valid=1 WHERE rowid=" + rows[i].rid + ";");
        }
        log("INFO", "已同步步数到本地防作弊明细表");
    } catch (e) {
        log("WARN", "同步步数明细失败: " + e.message);
    }
}

// 咕咚是否真的在记录：注入的坐标只有在咕咚"正在记"的时候才算数。
// 咕咚停在暂停/未开始界面时，坐标照常每秒在动，但它不累计距离 —— 看起来就像"点了没反应"。
const CODON_RUN_ACTIVITY = "com.sport2019.ui.SportingRunActivity";
let codonCache = { at: 0, value: null };
function getCodoonStatus(done) {
    const now = Date.now();
    if (codonCache.value && now - codonCache.at < 2000) return done(codonCache.value);
    if (!connected) {
        return done({ checked: false, installed: false, onRunScreen: false, hint: "未连接模拟器" });
    }
    const cmd = "echo @@PM; pm list packages " + CODON_PKG + "; echo @@ACT; dumpsys activity activities | grep -m1 topResumedActivity";
    execFile(MUMU_ADB, ["-s", ADB_SERIAL, "shell", cmd], { encoding: "utf8", timeout: 6000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, function (err, stdout) {
        let st;
        if (err) {
            st = { checked: false, installed: false, onRunScreen: false, hint: "读取咕咚状态失败: " + String(err.message || "").split("\n")[0] };
        } else {
            const out = String(stdout || "");
            const installed = out.indexOf("package:" + CODON_PKG) >= 0;
            const actPart = out.indexOf("@@ACT") >= 0 ? out.slice(out.indexOf("@@ACT")) : "";
            const foreground = actPart.indexOf(CODON_PKG + "/") >= 0;
            const onRunScreen = foreground && actPart.indexOf(CODON_RUN_ACTIVITY) >= 0;
            let hint;
            if (!installed) hint = "模拟器里没装咕咚";
            else if (onRunScreen) hint = "咕咚正在跑步界面";
            else if (foreground) hint = "咕咚在前台，但不在跑步界面";
            else hint = "咕咚不在前台，请先在咕咚里点“开始跑步”";
            st = { checked: true, installed: installed, foreground: foreground, onRunScreen: onRunScreen, hint: hint };
        }
        codonCache = { at: Date.now(), value: st };
        done(st);
    });
}

function patchCodoonRecord(params) {
    if (!connected) return { success: false, error: "请先连接模拟器" };
    if (!params || !params.enabled) return { success: false, error: "该功能未开启，请先勾选启用修改" };
    if (!ensureRoot()) {
        return { success: false, error: "模拟器没有 root 权限，无法写入咕咚数据库：请在 MuMu 设置 → 其他 里打开 ROOT 权限并重启模拟器" };
    }
    try {
        const backupPath = "/data/local/tmp/Sports.db.bak_" + Date.now();
        adbShellArgs(["cp", CODON_DB, backupPath]);
        adbShellArgs(["am", "force-stop", CODON_PKG]);
        log("INFO", "已停止咕咚并备份数据库: " + backupPath);

        let rows = JSON.parse(sqliteQuery("SELECT id,distance,totaltime FROM gpsmain WHERE isupload=0 ORDER BY id DESC LIMIT 1;"));
        if (!rows || !rows.length) {
            log("WARN", "没有未上传记录，改为修改最新一条跑步记录");
            rows = JSON.parse(sqliteQuery("SELECT id,distance,totaltime FROM gpsmain ORDER BY id DESC LIMIT 1;"));
        }
        if (!rows || !rows.length) return { success: false, error: "未找到跑步记录" };
        const rec = rows[0];
        const sportId = Number(rec.id);
        const distanceM = Number(rec.distance) * 1000;
        const durationMin = (Number(rec.totaltime) || 0) / 60000;

        const stride = Number(params.stride) || 1.05;
        let steps = parseInt(params.steps) || 0;
        if (steps <= 0) steps = Math.max(1, Math.round(distanceM / stride));
        let cadence = parseInt(params.cadence) || 0;
        if (cadence <= 0 && durationMin > 0) cadence = Math.round(steps / durationMin);
        if (cadence <= 0) cadence = 170;
        const maxCadence = Math.min(240, cadence + 10 + Math.floor(Math.random() * 6));
        const actualStride = steps > 0 ? distanceM / steps : 0;

        sqliteExec("UPDATE gpsmain SET total_step=" + steps + ", average_step_cadence=" + cadence + ", max_step_cadence=" + maxCadence + " WHERE id=" + sportId + ";");
        patchCheatchecking(sportId, steps);

        // 写完必须读回确认，否则"成功了"可能只是 sqlite 静默失败
        let check = [];
        try {
            check = JSON.parse(sqliteQuery("SELECT total_step,average_step_cadence FROM gpsmain WHERE id=" + sportId + ";"));
        } catch (e) { check = []; }
        const got = check && check[0] ? Number(check[0].total_step) : NaN;
        if (got !== steps) {
            return { success: false, error: "写入未生效（读回步数为 " + (isNaN(got) ? "空" : got) + "），数据库备份在 " + backupPath };
        }

        log("INFO", "已写入咕咚记录 id=" + sportId + "：步数=" + steps + "，步频=" + cadence + " 步/分，步幅≈" + actualStride.toFixed(3) + " 米");
        try {
            adbShellArgs(["monkey", "-p", CODON_PKG, "-c", "android.intent.category.LAUNCHER", "1"]);
            log("INFO", "已重新拉起咕咚，记录列表下拉刷新即可看到");
        } catch (e) {
            log("WARN", "重新打开咕咚失败，请手动点开 App");
        }
        return { success: true, id: sportId, steps: steps, cadence: cadence, stride: actualStride, backupPath: backupPath };
    } catch (e) {
        log("ERROR", "修改咕咚本地记录失败: " + e.message);
        return { success: false, error: e.message };
    }
}

// ============ 系统时间设置 ============
function dateToPOSIX(dateStr, timeStr) {
    // dateStr: "2026-08-20", timeStr: "18:30" -> "082018302026.00"
    if (!dateStr) return null;
    var parts = dateStr.split("-");
    if (parts.length !== 3) return null;
    var mo = parts[1], d = parts[2], y = parts[0];
    var h = "00", mi = "00";
    if (timeStr) {
        var tp = timeStr.split(":");
        if (tp.length >= 1) h = tp[0];
        if (tp.length >= 2) mi = tp[1];
    }
    return mo + d + h + mi + y + ".00";
}

// ---- 时间设置工具（root 只获取一次 + 读回校验 + 失败回滚）----
var rootReady = false;
function adbShellStr(args) {
    return execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "shell"].concat(args), { encoding: "utf8", timeout: 8000 }).trim();
}
function adbSetAutoTime(on) {
    return adbShellStr(["settings", "put", "global", "auto_time", on ? "1" : "0"]);
}
function ensureRoot() {
    if (rootReady) return true;
    try {
        var out = execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "root"], { encoding: "utf8", timeout: 8000 }) || "";
        execFileSync(MUMU_ADB, ["-s", ADB_SERIAL, "wait-for-device"], { encoding: "utf8", timeout: 20000 });
        var id = adbShellStr(["id"]);
        rootReady = /uid=0/.test(id);
        if (rootReady) log("INFO", "已获得模拟器 root 权限");
        else log("WARN", "模拟器无 root 权限（当前 " + id + "）：请在 MuMu 设置→其他 中开启 ROOT 权限并重启模拟器，否则无法修改系统时间");
        if (/cannot run as root/.test(out)) log("WARN", out.trim());
    } catch (e) {
        rootReady = false;
        log("WARN", "获取 root 权限失败: " + e.message);
    }
    return rootReady;
}
// 必须另起一条命令读回: date <SET> 即使设置失败，stdout 也会打印你请求的那个时间
function readDeviceDate() {
    return adbShellStr(["date", "+%Y-%m-%dT%H:%M"]);
}
function normalizeTime(timeStr) {
    var m = /^(\d{1,2}):(\d{1,2})/.exec(String(timeStr == null ? "" : timeStr));
    if (!m) return "00:00";
    return ("0" + m[1]).slice(-2) + ":" + ("0" + m[2]).slice(-2);
}
function setSystemTime(dateStr, timeStr) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ""))) return { success: false, error: "日期格式错误" };
    var posix = dateToPOSIX(dateStr, timeStr);
    if (!posix) return { success: false, error: "日期格式错误" };
    var want = dateStr + "T" + normalizeTime(timeStr);
    if (!ensureRoot()) return { success: false, error: "模拟器没有 root 权限，无法修改系统时间（MuMu 设置→其他→ROOT权限，开启后重启模拟器）" };
    try {
        adbSetAutoTime(false);
        adbShellStr(["date", posix]);
        var actual = readDeviceDate();
        if (actual !== want) {
            try { adbSetAutoTime(true); } catch (e2) {}
            log("ERROR", "系统时间未生效: 期望 " + want + "，设备当前为 " + actual);
            return { success: false, error: "系统时间未生效（设备当前为 " + actual + "），请检查 MuMu 的 ROOT 权限" };
        }
        customTimeApplied = true;
        log("INFO", "系统时间已设置为: " + dateStr + " " + normalizeTime(timeStr) + "（已读回校验）");
        return { success: true };
    } catch (e) {
        try { adbSetAutoTime(true); } catch (e2) {}
        log("ERROR", "设置系统时间失败: " + e.message);
        return { success: false, error: e.message };
    }
}

// 启动兜底: 上次异常退出可能留下 auto_time=0（模拟器不再自动对时），这里纠正回来
function checkAutoTimeOnStart() {
    try {
        var v = adbShellStr(["settings", "get", "global", "auto_time"]);
        if (v === "0") {
            adbSetAutoTime(true);
            log("WARN", "检测到上次遗留的 auto_time=0，已恢复模拟器自动对时");
        }
    } catch (e) {}
}

function restoreSystemTime() {
    var now = new Date();
    var y = now.getFullYear(), mo = String(now.getMonth()+1).padStart(2,"0");
    var d = String(now.getDate()).padStart(2,"0");
    var h = String(now.getHours()).padStart(2,"0");
    var mi = String(now.getMinutes()).padStart(2,"0");
    var posix = mo + d + h + mi + y + ".00";
    var want = y + "-" + mo + "-" + d + "T" + h + ":" + mi;
    try {
        adbSetAutoTime(true);            // 先打开自动对时: 即使下面写时间失败，系统也会自己校准
        adbShellStr(["date", posix]);
        customTimeApplied = false;
        log("INFO", "已恢复真实时间: " + now.toLocaleString("zh-CN"));
        setTimeout(function () {
            try {
                var actual = readDeviceDate();
                if (actual !== want) log("WARN", "时间校验: 设备当前为 " + actual + "（期望 " + want + "），若未自动同步请在 MuMu 中检查自动对时");
            } catch (e5) {}
        }, 3000);
        return { success: true };
    } catch(e) {
        customTimeApplied = false;
        log("ERROR", "恢复时间失败: " + e.message);
        return { success: false, error: e.message };
    }
}

// ============ Simulator ============
// 支持的路线类型（椭圆已下线；旧的 settings.json 里若还留着会在这里被挡掉）
const ROUTE_TYPES = ["track_400", "track_200", "sim_400", "sim_200", "out_and_back", "custom"];
let running = false, elapsedTime = 0, elapsedDistance = 0;
let targetDistance = 2000, speedKmh = 10, timerId = null;
let startLat = 30.7468, startLon = 120.7165;
let currentLat = startLat, currentLon = startLon;
let routeType = "track_400", routeBearing = 45, trackBearing = 0;
let customWaypoints = [];
let realismEnabled = false;
const ROUTE_POINTS = 360;
let route = [], routeTotalDistance = 0;
let customTimeApplied = false;
let shakeTimer = null, shakeBusy = false;

function generateRoute() {
    switch (routeType) {
        case "out_and_back": return generateOutBackRoute();
        case "track_400": return generateTrackRoute();
        case "track_200": return generateTrackRoute();
        case "sim_400": return generateSimTrackRoute();
        case "sim_200": return generateSimTrackRoute();
        case "custom": return generateCustomRoute();
        default: return generateTrackRoute();
    }
}

function generateOutBackRoute() {
    const halfM = targetDistance / 2, cosLat = Math.cos(startLat * Math.PI / 180);
    const br = routeBearing * Math.PI / 180;
    const mLat = 111320, mLon = 111320 * cosLat;
    const dLat = (halfM / mLat) * Math.cos(br), dLon = (halfM / mLon) * Math.sin(br);
    const steps = ROUTE_POINTS / 2, pts = [];
    for (let i = 0; i <= steps; i++) {
        const r = i / steps;
        pts.push({ lat: startLat + dLat * r, lon: startLon + dLon * r });
    }
    for (let i = steps - 1; i >= 0; i--) {
        const r = i / steps;
        pts.push({ lat: startLat + dLat * r, lon: startLon + dLon * r });
    }
    return pts;
}
function generateTrackRoute() {
    // 400m: straights 84.39m, radius 36.5m; 200m: half scale
    const is200 = routeType === "track_200";
    const STRAIGHT = is200 ? 42.195 : 84.39, RADIUS = is200 ? 18.25 : 36.5;
    const cosLat = Math.cos(startLat * Math.PI / 180);
    const mLat = 111320, mLon = 111320 * cosLat;
    const halfS = STRAIGHT / 2, halfC = Math.PI * RADIUS;
    const totalLen = STRAIGHT * 2 + halfC * 2;
    const br = trackBearing * Math.PI / 180;
    const cosB = Math.cos(br), sinB = Math.sin(br);
    function rot(dx, dy) { return { x: dx * cosB - dy * sinB, y: dx * sinB + dy * cosB }; }
    const pts = [];
    for (let i = 0; i <= ROUTE_POINTS; i++) {
        const dist = (i / ROUTE_POINTS) * totalLen;
        let dx, dy;
        if (dist < STRAIGHT) {
            const r = dist / STRAIGHT;
            dx = -halfS + r * STRAIGHT;
            dy = -RADIUS;
        } else if (dist < STRAIGHT + halfC) {
            const r = (dist - STRAIGHT) / halfC;
            const a = -Math.PI / 2 + r * Math.PI;
            dx = halfS + RADIUS * Math.cos(a);
            dy = RADIUS * Math.sin(a);
        } else if (dist < STRAIGHT * 2 + halfC) {
            const r = (dist - STRAIGHT - halfC) / STRAIGHT;
            dx = halfS - r * STRAIGHT;
            dy = RADIUS;
        } else {
            const r = (dist - STRAIGHT * 2 - halfC) / halfC;
            const a = Math.PI / 2 + r * Math.PI;
            dx = -halfS + RADIUS * Math.cos(a);
            dy = RADIUS * Math.sin(a);
        }
        const rxy = rot(dx, dy);
        pts.push({ lat: startLat + rxy.y / mLat, lon: startLon + rxy.x / mLon });
    }
    return pts;
}

function generateSimTrackRoute() {
    const is200 = routeType === "sim_200";
    const targetMeters = is200 ? 200 : 400;
    const N = ROUTE_POINTS;
    const baseR = targetMeters / (2 * Math.PI);
    const AXIS_X = 1.22, AXIS_Y = 0.82;
    const br = trackBearing * Math.PI / 180;
    const cosB = Math.cos(br), sinB = Math.sin(br);

    const raw = [];
    for (let i = 0; i < N; i++) {
        const a = (2 * Math.PI * i) / N;
        const wave = 1
            + 0.055 * Math.sin(3 * a + 0.7)
            + 0.035 * Math.sin(7 * a + 1.9)
            + 0.020 * Math.sin(11 * a + 0.3);
        const x = baseR * AXIS_X * Math.cos(a) * wave;
        const y = baseR * AXIS_Y * Math.sin(a) * wave;
        raw.push({ x, y });
    }

    let rawLen = 0;
    for (let i = 0; i < N; i++) {
        const j = (i + 1) % N;
        const dx = raw[j].x - raw[i].x, dy = raw[j].y - raw[i].y;
        rawLen += Math.sqrt(dx * dx + dy * dy);
    }
    const scale = targetMeters / rawLen;

    const cosLat = Math.cos(startLat * Math.PI / 180);
    const mLat = 111320, mLon = 111320 * cosLat;
    const pts = [];
    for (let i = 0; i < N; i++) {
        const x = raw[i].x * scale, y = raw[i].y * scale;
        const rx = x * cosB - y * sinB;
        const ry = x * sinB + y * cosB;
        pts.push({ lat: startLat + ry / mLat, lon: startLon + rx / mLon });
    }
    pts.push({ lat: pts[0].lat, lon: pts[0].lon });
    return pts;
}

function generateCustomRoute() {
    if (customWaypoints.length < 2) return generateTrackRoute();
    const pts = [];
    for (let w = 0; w < customWaypoints.length - 1; w++) {
        const f = customWaypoints[w], t = customWaypoints[w + 1];
        const segD = haversine(f.lat, f.lon, t.lat, t.lon);
        const n = Math.max(2, Math.round(segD / 5));
        for (let i = 0; i < n; i++) {
            const r = i / (n - 1);
            pts.push({ lat: f.lat + (t.lat - f.lat) * r, lon: f.lon + (t.lon - f.lon) * r });
        }
    }
    return pts;
}

function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calcRouteLength(pts) {
    let t = 0;
    for (let i = 0; i < pts.length - 1; i++) t += haversine(pts[i].lat, pts[i].lon, pts[i + 1].lat, pts[i + 1].lon);
    return t;
}

function calcRouteTotalDistance() {
    return calcRouteLength(route);
}

// 只生成预览用的路线：临时借用全局参数，算完立刻还原，不影响正在跑的这次
function buildRoute(cfg) {
    const saved = {
        routeType, routeBearing, trackBearing,
        customWaypoints, startLat, startLon, targetDistance
    };
    try {
        const p = cfg || {};
        if (p.routeType) routeType = String(p.routeType);
        if (isFinite(Number(p.routeBearing))) routeBearing = Number(p.routeBearing);
        if (isFinite(Number(p.trackBearing))) trackBearing = Number(p.trackBearing);
        if (isFinite(Number(p.lat))) startLat = Number(p.lat);
        if (isFinite(Number(p.lon))) startLon = Number(p.lon);
        if (isFinite(Number(p.distance)) && Number(p.distance) > 0) targetDistance = Number(p.distance);
        if (Array.isArray(p.customWaypoints)) {
            customWaypoints = p.customWaypoints
                .map(function (w) {
                    if (!w) return null;
                    const la = Number(w.lat !== undefined ? w.lat : w[0]);
                    const lo = Number(w.lon !== undefined ? w.lon : w[1]);
                    return isFinite(la) && isFinite(lo) ? { lat: la, lon: lo } : null;
                })
                .filter(Boolean);
        }
        const pts = generateRoute();
        return { points: pts, totalDistance: calcRouteLength(pts) };
    } finally {
        routeType = saved.routeType; routeBearing = saved.routeBearing;
        trackBearing = saved.trackBearing;
        customWaypoints = saved.customWaypoints;
        startLat = saved.startLat; startLon = saved.startLon;
        targetDistance = saved.targetDistance;
    }
}

function getRoutePointWithHeading(distance) {
    if (route.length < 2) return { lat: currentLat, lon: currentLon, heading: 0 };
    const loops = routeType === "custom" ? false : true;
    const d = loops ? (distance % routeTotalDistance) : Math.min(distance, routeTotalDistance);
    let acc = 0;
    for (let i = 0; i < route.length - 1; i++) {
        const seg = haversine(route[i].lat, route[i].lon, route[i + 1].lat, route[i + 1].lon);
        if (acc + seg >= d || i === route.length - 2) {
            const r = seg > 0 ? (d - acc) / seg : 0;
            const lat = route[i].lat + r * (route[i + 1].lat - route[i].lat);
            const lon = route[i].lon + r * (route[i + 1].lon - route[i].lon);
            const cosLat = Math.cos(lat * Math.PI / 180);
            const north = (route[i + 1].lat - route[i].lat) * 111320;
            const east = (route[i + 1].lon - route[i].lon) * 111320 * cosLat;
            const len = Math.sqrt(north * north + east * east);
            const heading = len > 0 ? Math.atan2(east / len, north / len) : 0;
            return { lat: lat, lon: lon, heading: heading };
        }
        acc += seg;
    }
    return { lat: route[route.length - 1].lat, lon: route[route.length - 1].lon, heading: 0 };
}

function offsetByMeters(lat, lon, heading, meters) {
    const cosLat = Math.cos(lat * Math.PI / 180);
    const fN = Math.cos(heading), fE = Math.sin(heading);
    const dN = -meters * fE;
    const dE = meters * fN;
    return { lat: lat + dN / 111320, lon: lon + dE / (111320 * cosLat) };
}

function isRealismRoute() {
    return routeType === "track_400" || routeType === "track_200" || routeType === "sim_400" || routeType === "sim_200";
}

function realismLateralOffset(distance) {
    const lap = routeTotalDistance > 0 ? distance / routeTotalDistance : 0;
    const within = distance % routeTotalDistance;
    const lapDrift = 3.2 * Math.sin(lap * 2.39996323 + 0.7) + 1.6 * Math.sin(lap * 0.8317 + 2.1);
    const breathing = 1.1 * Math.sin((within / routeTotalDistance) * Math.PI * 4 + lap * 1.7);
    const entryLen = Math.min(routeTotalDistance * 0.5, 220);
    const entry = distance < entryLen ? 5 * (1 - distance / entryLen) : 0;
    return lapDrift + breathing + entry;
}

function getPositionOnRoute(distance) {
    const base = getRoutePointWithHeading(distance);
    if (!realismEnabled || !isRealismRoute()) return { lat: base.lat, lon: base.lon };
    const offset = realismLateralOffset(distance);
    return offsetByMeters(base.lat, base.lon, base.heading, offset);
}

function addJitter(lat, lon) {
    return { lat: lat + (Math.random() - 0.5) * 0.00001, lon: lon + (Math.random() - 0.5) * 0.00001 };
}

function startRunning() {
    if (running) return { success: false, error: "已经在跑了，请先停止" };
    if (!connected) {
        log("ERROR", "请先连接模拟器");
        broadcast({ type: "error", message: "请先连接模拟器" });
        return { success: false, error: "请先连接模拟器" };
    }
    running = true; elapsedTime = 0; elapsedDistance = 0;
    targetDistance = simState.targetDistance; speedKmh = simState.speed;
    startLat = simState.startLat; startLon = simState.startLon;
    currentLat = startLat; currentLon = startLon;
    routeType = simState.routeType || "track_400";
    if (ROUTE_TYPES.indexOf(routeType) < 0) routeType = "track_400";
    routeBearing = simState.routeBearing || 45;
    trackBearing = simState.trackBearing || 0;
    customWaypoints = simState.customWaypoints || [];
    realismEnabled = !!simState.realismEnabled;

    // 参数兜底：速度 0 会让跑步卡死，距离 0 会立刻结束
    speedKmh = Math.min(30, Math.max(1, Number(speedKmh) || 10));
    targetDistance = Math.min(100000, Math.max(100, Number(targetDistance) || 2000));
    simState.speed = speedKmh;
    simState.targetDistance = targetDistance;

    route = generateRoute();
    routeTotalDistance = calcRouteTotalDistance();
    if (!route || route.length < 2 || !(routeTotalDistance > 0)) {
        log("WARN", "路线长度异常（自定义点太少？），已回退为 400 米标准跑道");
        routeType = "track_400";
        simState.routeType = "track_400";
        route = generateTrackRoute();
        routeTotalDistance = calcRouteTotalDistance();
    }
    log("INFO", "路线: " + routeType + ", 总长: " + (routeTotalDistance / 1000).toFixed(2) + "km");
    const startPos = getPositionOnRoute(0);
    var wgs = gcj02ToWgs84(startPos.lat, startPos.lon); injectGPS(wgs.lat + CALIB_LAT, wgs.lon + CALIB_LON);
    log("INFO", "开始跑步 - 目标: " + (targetDistance / 1000).toFixed(1) + "km, 速度: " + speedKmh + "km/h");
    if (speedKmh > CODON_SAFE_KMH) {
        log("WARN", "速度 " + speedKmh + " km/h 快于 24 km/h（2'30\"/km）：实测咕咚会抽点（12~24 秒才记 1 个点），轨迹会变成折线且里程偏少");
    }

    timerId = setInterval(function() {
        if (!running) return;
        elapsedTime++;
        const speedMs = (speedKmh * 1000) / 3600;
        elapsedDistance += speedMs;
        if (elapsedDistance >= targetDistance) {
            elapsedDistance = targetDistance;
            stopRunning();
            log("INFO", "跑步完成！");
            broadcast(Object.assign({ type: "finished" }, runSummary()));
            return;
        }
        const pos = getPositionOnRoute(elapsedDistance);
        const j = addJitter(pos.lat, pos.lon);
        currentLat = j.lat; currentLon = j.lon;
        var wgs = gcj02ToWgs84(currentLat, currentLon); injectGPS(wgs.lat + CALIB_LAT, wgs.lon + CALIB_LON);
        broadcast(Object.assign({ type: "update" }, runSummary(), {
            elapsedDistance: Math.round(elapsedDistance * 10) / 10
        }));
        if (elapsedTime % 5 === 0) log("GPS", "位置: " + currentLat.toFixed(7) + ", " + currentLon.toFixed(7) + " | 距离: " + (elapsedDistance / 1000).toFixed(2) + "km");
    }, UPDATE_INTERVAL);
    saveSettings();
    broadcast({ type: "started" });
    if (simState.shakeEnabled) startShake(parseInt(simState.cadence) || 0);
    return { success: true };
}

// 统一的运行状态快照：SSE 首帧、/api/status、停止事件都用它，避免各接口字段不一致
function runSummary() {
    return {
        connected: connected, running: running,
        device: deviceName, platform: devicePlatform,
        elapsedTime: elapsedTime, elapsedDistance: elapsedDistance,
        currentLat: currentLat, currentLon: currentLon,
        speed: speedKmh, targetDistance: targetDistance,
        routeType: routeType, routeTotalDistance: routeTotalDistance,
        progress: targetDistance > 0 ? Math.min(100, Math.round(elapsedDistance / targetDistance * 100)) : 0,
        customTimeApplied: customTimeApplied
    };
}

function stopRunning() {
    const wasRunning = running;
    running = false;
    if (timerId) { clearInterval(timerId); timerId = null; }
    stopShake();
    if (wasRunning) {
        broadcast(Object.assign({ type: "stopped" }, runSummary()));
        log("INFO", "已停止 · 距离 " + (elapsedDistance / 1000).toFixed(2) + " km / 用时 " +
            Math.floor(elapsedTime / 60) + " 分 " + (elapsedTime % 60) + " 秒");
    } else {
        broadcast(Object.assign({ type: "state" }, runSummary()));
    }
    if (customTimeApplied) {
        var tr = restoreSystemTime();
        if (tr && tr.success) log("INFO", "跑步结束，已自动恢复真实时间");
    }
}

function triggerShake() {
    if (shakeBusy) return;
    shakeBusy = true;
    exec('"' + MUMU_CLI + '" control --vmindex ' + VM_INDEX + ' tool func --name shake', { timeout: 5000 }, function(err) {
        shakeBusy = false;
        if (err) log("ERROR", "晃动计步触发失败: " + err.message);
    });
}
function startShake(cadence) {
    stopShake();
    if (!cadence || cadence <= 0) return;
    var ms = Math.max(180, Math.round(60000 / cadence));
    shakeTimer = setInterval(triggerShake, ms);
    log("INFO", "实验性晃动计步已开启: " + cadence + " 步/分钟");
}
function stopShake() {
    if (shakeTimer) { clearInterval(shakeTimer); shakeTimer = null; }
    shakeBusy = false;
}

function resetSim() {
    stopRunning();
    elapsedTime = 0; elapsedDistance = 0;
    currentLat = startLat; currentLon = startLon;
    broadcast({ type: "reset" });
}

// ============ HTTP ============
const clients = new Set();
function broadcast(data) {
    if (clients.size === 0) return;
    const msg = "data: " + JSON.stringify(data) + "\n\n";
    for (const res of clients) {
        try {
            if (res.writableEnded || res.destroyed) { clients.delete(res); continue; }
            res.write(msg);
        } catch (e) {
            clients.delete(res);
        }
    }
}
// SSE 心跳：长时间没有数据时也发一行注释，防止浏览器/代理把连接当空闲断掉
setInterval(function () {
    for (const res of clients) {
        try {
            if (res.writableEnded || res.destroyed) { clients.delete(res); continue; }
            res.write(": ping\n\n");
        } catch (e) { clients.delete(res); }
    }
}, 15000).unref();
function log(level, message) {
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    broadcast({ type: "log", time: time, level: level, message: message });
    console.log("[" + time + "] [" + level + "] " + message);
}

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json",
    ".png": "image/png",
    ".ico": "image/x-icon"
};
function serveFile(res, fp) {
    const ext = path.extname(fp).toLowerCase();
    try {
        const c = fs.readFileSync(fp);
        const head = { "Content-Type": MIME[ext] || "application/octet-stream" };
        // 页面改了以后刷新就能看到，不用清缓存
        if (ext === ".html") head["Cache-Control"] = "no-store";
        res.writeHead(200, head);
        res.end(c);
    } catch (e) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
    }
}

const SETTINGS_FILE = path.join(__dirname, "settings.json");

// 前端/启动接口用的字段名 -> simState 字段名
const SETTING_ALIAS = { distance: "targetDistance", lat: "startLat", lon: "startLon" };
const SETTING_NUMS = ["startLat", "startLon", "speed", "targetDistance", "routeBearing", "trackBearing",
    "customDistance", "cadence", "patchCadence", "patchStride", "patchSteps"];
const SETTING_BOOLS = ["realismEnabled", "shakeEnabled", "patchRecordEnabled"];

// 只覆盖"确实传了值"的字段，0 这种合法值不会被当成空值丢掉
function applySettingsPatch(d) {
    if (!d || typeof d !== "object") return;
    const src = Object.assign({}, d);
    Object.keys(SETTING_ALIAS).forEach(function (k) {
        if (src[k] !== undefined && src[SETTING_ALIAS[k]] === undefined) src[SETTING_ALIAS[k]] = src[k];
    });
    SETTING_NUMS.forEach(function (k) {
        if (src[k] === undefined || src[k] === null || src[k] === "") return;
        const n = Number(src[k]);
        if (isFinite(n)) simState[k] = n;
    });
    // 速度与前端滑块保持一致：4.0 ~ 30.0 km/h（配速 15'00" ~ 2'00"/km）
    if (isFinite(Number(simState.speed))) simState.speed = Math.min(30, Math.max(4, Number(simState.speed)));
    SETTING_BOOLS.forEach(function (k) {
        if (src[k] !== undefined && src[k] !== null) simState[k] = !!src[k];
    });
    if (typeof src.routeType === "string" && ROUTE_TYPES.indexOf(src.routeType) >= 0) simState.routeType = src.routeType;
    if (Array.isArray(src.customWaypoints)) {
        simState.customWaypoints = src.customWaypoints
            .map(function (p) {
                if (!p) return null;
                const la = Number(p.lat !== undefined ? p.lat : p[0]);
                const lo = Number(p.lon !== undefined ? p.lon : p[1]);
                return isFinite(la) && isFinite(lo) ? { lat: la, lon: lo } : null;
            })
            .filter(Boolean);
    }
}

function loadSettings() {
    try {
        const d = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
        applySettingsPatch(d);
        log("INFO", "已加载保存的设置");
        return true;
    } catch (e) { return false; }
}
function saveSettings() {
    try {
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify(simState, null, 2), "utf8");
        return true;
    } catch (e) {
        log("WARN", "设置保存失败: " + e.message);
        return false;
    }
}

let simState = {
    targetDistance: 2000, speed: 10,
    startLat: 30.7468, startLon: 120.7165,
    routeType: "track_400", routeBearing: 45, trackBearing: 0,
    customWaypoints: [],
    customDistance: 2000, realismEnabled: false,
    shakeEnabled: false, cadence: 170,
    patchRecordEnabled: false, patchCadence: 170, patchStride: 1.05, patchSteps: 0,
};
loadSettings();

// 启动时把"已保存的设置"同步到运行状态，避免 /api/status 和 /api/settings 报的数对不上
(function syncRuntimeFromSettings() {
    if (isFinite(Number(simState.targetDistance))) targetDistance = Number(simState.targetDistance);
    if (isFinite(Number(simState.speed))) speedKmh = Number(simState.speed);
    if (isFinite(Number(simState.startLat))) startLat = Number(simState.startLat);
    if (isFinite(Number(simState.startLon))) startLon = Number(simState.startLon);
    if (simState.routeType) routeType = simState.routeType;
    currentLat = startLat; currentLon = startLon;
})();

// 统一解析请求体：容忍 BOM（记事本/PowerShell 存的文件会带）、空体
function parseBody(buf) {
    let s = String(buf == null ? "" : buf).replace(/^\uFEFF/, "").trim();
    if (!s) return {};
    return JSON.parse(s);
}

const server = http.createServer(function(req, res) {
    const url = new URL(req.url, "http://localhost:" + PORT);

    if (url.pathname === "/events") {
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive"
        });
        res.write("retry: 3000\n\n");
        // 首帧就把"连接状态 + 运行状态 + 当前设置"一次给全，刷新页面不会丢状态
        res.write("data: " + JSON.stringify(Object.assign({ type: "state", settings: simState }, runSummary())) + "\n\n");
        clients.add(res);
        req.on("close", function() { clients.delete(res); });
        return;
    }

    if (url.pathname === "/api/connect") {
        var connResult = connectDevice();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: connResult }));
        return;
    }

    if (url.pathname === "/api/settings") {
        if (req.method === "POST") {
            let b = "";
            req.on("data", function(c) { b += c; });
            req.on("end", function() {
                let ok = true, err = null;
                try {
                    applySettingsPatch(parseBody(b));
                    ok = saveSettings();
                } catch (e) { ok = false; err = e.message; }
                res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: ok, error: err, settings: simState }));
            });
        } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ settings: simState }));
        }
        return;
    }

    // 只算轨迹预览，不写设备、不改运行状态（前端地图用）
    if (url.pathname === "/api/preview" && req.method === "POST") {
        let body = "";
        req.on("data", function(c) { body += c; });
        req.on("end", function() {
            let d;
            try {
                d = parseBody(body);
            } catch (pe) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: false, error: "请求体不是合法 JSON: " + pe.message }));
                return;
            }
            let result;
            try {
                const r = buildRoute(d);
                const pts = r.points || [];
                const stepN = Math.max(1, Math.ceil(pts.length / 240));
                const out = [];
                for (let i = 0; i < pts.length; i += stepN) {
                    out.push([Number(pts[i].lat.toFixed(7)), Number(pts[i].lon.toFixed(7))]);
                }
                const last = pts.length ? pts[pts.length - 1] : null;
                if (last) {
                    const tail = [Number(last.lat.toFixed(7)), Number(last.lon.toFixed(7))];
                    const prev = out.length ? out[out.length - 1] : null;
                    if (!prev || prev[0] !== tail[0] || prev[1] !== tail[1]) out.push(tail);
                }
                result = {
                    success: out.length >= 2,
                    points: out,
                    totalDistance: Math.round((r.totalDistance || 0) * 10) / 10
                };
                if (!result.success) result.error = "轨迹点不足：自定义路线至少需要 2 个点";
            } catch (e) {
                result = { success: false, error: e.message };
            }
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify(result));
        });
        return;
    }

    if (url.pathname === "/api/start" && req.method === "POST") {
        let body = "";
        req.on("data", function(c) { body += c; });
        req.on("end", function() {
            let d;
            try {
                d = parseBody(body);
            } catch (pe) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: false, error: "请求体不是合法 JSON: " + pe.message }));
                return;
            }
            applySettingsPatch(d);
            getCodoonStatus(function (cs) {
                const r = startRunning();
                if (r.success && cs.checked && cs.installed && !cs.onRunScreen) {
                    r.warning = "能开跑，但咕咚现在不在“跑步中”界面（" + cs.hint + "）：坐标会照常注入，却不一定会被咕咚计入。建议先在咕咚里点开始，再点这里的开始跑步。";
                    log("WARN", r.warning);
                }
                res.writeHead(r.success ? 200 : 400, { "Content-Type": "application/json" });
                res.end(JSON.stringify(r));
            });
        });
        return;
    }

    if (url.pathname === "/api/stop") {
        if (req.method !== "POST") { res.writeHead(405); res.end("Method Not Allowed"); return; }
        stopRunning();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(Object.assign({ success: true }, runSummary())));
        return;
    }

    if (url.pathname === "/api/status") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(runSummary()));
        return;
    }

    if (url.pathname === "/api/codoon") {
        getCodoonStatus(function (st) {
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify(st));
        });
        return;
    }

    if (url.pathname === "/api/reset") {
        if (req.method !== "POST") { res.writeHead(405); res.end("Method Not Allowed"); return; }
        resetSim();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(Object.assign({ success: true }, runSummary())));
        return;
    }

    if (url.pathname === "/api/patch-codoon" && req.method === "POST") {
        let body = "";
        req.on("data", function(c) { body += c; });
        req.on("end", function() {
            try {
                const d = parseBody(body);
                const result = patchCodoonRecord(d);
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(result));
            } catch (e) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: false, error: e.message }));
            }
        });
        return;
    }

    if (url.pathname === "/api/settime" && req.method === "POST") {
        let body = "";
        req.on("data", function(c) { body += c; });
        req.on("end", function() {
            try {
                const d = parseBody(body);
                var result = setSystemTime(d.date, d.time);
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify(result));
            } catch(e) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ success: false, error: e.message }));
            }
        });
        return;
    }

    if (url.pathname === "/api/restoretime") {
        var result = restoreSystemTime();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
        return;
    }

    if (url.pathname.indexOf("/api/") === 0) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ success: false, error: "接口不存在: " + url.pathname }));
        return;
    }

    // 静态文件：只允许 public 目录内的文件，挡掉 ../ 穿越
    let rel;
    try {
        rel = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    } catch (e) {
        res.writeHead(400); res.end("Bad Request"); return;
    }
    const fp = path.resolve(PUBLIC_DIR, "." + rel);
    if (fp !== PUBLIC_DIR && fp.indexOf(PUBLIC_DIR + path.sep) !== 0) {
        log("WARN", "拦截了越界的静态请求: " + url.pathname);
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
    }
    serveFile(res, fp);
});

function shutdown(code) {
    try { stopRunning(); } catch (e) {}
    try { if (customTimeApplied) restoreSystemTime(); } catch (e) {}
    process.exit(code || 0);
}
process.on("SIGINT", function() { shutdown(0); });
process.on("SIGTERM", function() { shutdown(0); });

// 兜底：未捕获异常别悄悄死掉，先把可能被改过的系统时间还原
process.on("uncaughtException", function(err) {
    console.error("[FATAL] " + (err && err.stack ? err.stack : err));
    try { if (customTimeApplied) { restoreSystemTime(); console.error("[FATAL] 已尝试恢复真实时间"); } } catch (e) {}
    process.exit(1);
});

server.on("error", function(err) {
    if (err && err.code === "EADDRINUSE") {
        console.error("\n[启动失败] 端口 " + PORT + " 已被占用。");
        console.error("  可能是上一次的校园跑服务还在后台，先关掉它；或者换个端口启动：");
        console.error("  PowerShell:  $env:PORT=3001; node server.js\n");
    } else {
        console.error("[启动失败] " + (err && err.message ? err.message : err));
    }
    process.exit(1);
});

initMuMuPaths();
connectDevice();
checkAutoTimeOnStart();

// 模拟器可能比服务起得晚：没连上时每 15 秒静默重试一次，连上后不再打扰
setInterval(function() {
    if (running || connected) return;
    connectDevice(true);
}, 15000).unref();

server.listen(PORT, HOST, function() {
    log("INFO", "MuMu版服务已启动: http://" + HOST + ":" + PORT);
    if (OPEN_BROWSER) {
        exec("start http://" + HOST + ":" + PORT, function() {});
    }
    console.log("\n========================================");
    console.log("  校园跑模拟器 (MuMu版)");
    console.log("  http://" + HOST + ":" + PORT);
    console.log("  mumu-cli: " + MUMU_CLI + (MUMU_SOURCE ? "  [" + MUMU_SOURCE + "]" : "  （未找到，可设 MUMU_HOME 环境变量）"));
    console.log("========================================\n");
});
