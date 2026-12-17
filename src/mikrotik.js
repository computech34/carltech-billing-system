"use strict";

const net = require("node:net");
const tls = require("node:tls");
const { decryptSecret } = require("./auth");

// --- RouterOS Binary API wire protocol (zero dependencies) ---

function encodeWord(str) {
  const buf = Buffer.from(String(str), "utf8");
  const len = buf.length;
  let lenBuf;
  if (len < 0x80) {
    lenBuf = Buffer.from([len]);
  } else if (len < 0x4000) {
    const val = len | 0x8000;
    lenBuf = Buffer.from([(val >> 8) & 0xff, val & 0xff]);
  } else if (len < 0x200000) {
    const val = len | 0xc00000;
    lenBuf = Buffer.from([(val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff]);
  } else if (len < 0x10000000) {
    const val = len | 0xe0000000;
    lenBuf = Buffer.from([(val >> 24) & 0xff, (val >> 16) & 0xff, (val >> 8) & 0xff, val & 0xff]);
  } else {
    lenBuf = Buffer.from([0xf0, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]);
  }
  return Buffer.concat([lenBuf, buf]);
}

function encodeSentence(words) {
  return Buffer.concat([...words.map(encodeWord), Buffer.from([0])]);
}

function decodeLength(buf, offset) {
  if (offset >= buf.length) return null;
  const b0 = buf[offset];
  if ((b0 & 0x80) === 0) return { length: b0, bytesRead: 1 };
  if ((b0 & 0xc0) === 0x80) {
    if (offset + 1 >= buf.length) return null;
    return { length: ((b0 & ~0xc0) << 8) + buf[offset + 1], bytesRead: 2 };
  }
  if ((b0 & 0xe0) === 0xc0) {
    if (offset + 2 >= buf.length) return null;
    return { length: ((b0 & ~0xe0) << 16) + (buf[offset + 1] << 8) + buf[offset + 2], bytesRead: 3 };
  }
  if ((b0 & 0xf0) === 0xe0) {
    if (offset + 3 >= buf.length) return null;
    return {
      length: ((b0 & ~0xf0) << 24) + (buf[offset + 1] << 16) + (buf[offset + 2] << 8) + buf[offset + 3],
      bytesRead: 4
    };
  }
  if (offset + 4 >= buf.length) return null;
  return {
    length: (buf[offset + 1] << 24) + (buf[offset + 2] << 16) + (buf[offset + 3] << 8) + buf[offset + 4],
    bytesRead: 5
  };
}

function parseSentenceAttrs(words) {
  const obj = {};
  for (const w of words) {
    if (w.startsWith("=")) {
      const idx = w.indexOf("=", 1);
      if (idx > 1) {
        obj[w.slice(1, idx)] = w.slice(idx + 1);
      }
    }
  }
  return obj;
}

async function runBinaryApi(router, password, commands, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const port = Number(router.port || (router.use_tls ? 8729 : 8728));
    const socket = router.use_tls
      ? tls.connect({ host: router.host, port, rejectUnauthorized: false })
      : net.createConnection({ host: router.host, port });

    let buffer = Buffer.alloc(0);
    let currentWords = [];
    const results = [];
    let stage = "login";
    let cmdIndex = 0;
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => finish(new Error("MikroTik API connection timed out.")), timeoutMs);

    const sendNextCommand = () => {
      if (cmdIndex >= commands.length) {
        return finish(null, results);
      }
      const cmd = commands[cmdIndex++];
      results.push([]);
      socket.write(encodeSentence(cmd));
    };

    socket.on("connect", () => {
      socket.write(encodeSentence(["/login", `=name=${router.username}`, `=password=${password}`]));
    });

    socket.on("secureConnect", () => {
      if (stage === "login") {
        // Already sent or send once
      }
    });

    socket.on("error", (err) => finish(err));

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        const lenInfo = decodeLength(buffer, 0);
        if (!lenInfo) break;
        const { length, bytesRead } = lenInfo;
        if (buffer.length < bytesRead + length) break;
        const word = buffer.slice(bytesRead, bytesRead + length).toString("utf8");
        buffer = buffer.slice(bytesRead + length);

        if (length === 0) {
          const sentence = currentWords;
          currentWords = [];
          const reply = sentence[0];

          if (stage === "login") {
            if (reply === "!done") {
              stage = "commands";
              sendNextCommand();
            } else if (reply === "!trap" || reply === "!fatal") {
              const attrs = parseSentenceAttrs(sentence);
              return finish(new Error(attrs.message || "MikroTik login failed."));
            }
          } else {
            if (reply === "!re") {
              results[results.length - 1].push(parseSentenceAttrs(sentence));
            } else if (reply === "!done") {
              sendNextCommand();
            } else if (reply === "!trap" || reply === "!fatal") {
              const attrs = parseSentenceAttrs(sentence);
              return finish(new Error(attrs.message || "MikroTik command rejected."));
            }
          }
        } else {
          currentWords.push(word);
        }
      }
    });
  });
}

// --- RouterOS v7 REST API helper ---

async function callRestApi(router, password, method, resourcePath, body = null) {
  const scheme = router.use_tls ? "https" : "http";
  const port = Number(router.port || (router.use_tls ? 443 : 80));
  const url = `${scheme}://${router.host}:${port}/rest${resourcePath}`;
  const auth = Buffer.from(`${router.username}:${password}`).toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json"
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      throw new Error(parsed?.detail || parsed?.message || `RouterOS REST returned ${response.status}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

function getRouterPassword(router, masterKey) {
  if (!router.secret_enc) return "";
  return decryptSecret(router.secret_enc, masterKey) || "";
}

async function testRouterConnection(router, masterKey) {
  if (router.api_type === "mock") {
    return {
      ok: true,
      mode: "mock",
      identity: router.name,
      version: "7.16 (Simulator)",
      boardName: "CHR-Sim",
      uptime: "14d 06:12:44",
      cpuLoad: "4%"
    };
  }

  const password = getRouterPassword(router, masterKey);
  if (router.api_type === "rest") {
    const res = await callRestApi(router, password, "GET", "/system/resource");
    const info = Array.isArray(res) ? res[0] : res;
    return {
      ok: true,
      mode: "rest",
      identity: router.name,
      version: info?.version || "RouterOS v7+",
      boardName: info?.["board-name"] || "MikroTik",
      uptime: info?.uptime || "unknown",
      cpuLoad: info?.["cpu-load"] != null ? `${info["cpu-load"]}%` : "—"
    };
  }

  const [resources] = await runBinaryApi(router, password, [["/system/resource/print"]]);
  const info = resources?.[0] || {};
  return {
    ok: true,
    mode: "api",
    identity: router.name,
    version: info.version || "RouterOS",
    boardName: info["board-name"] || "MikroTik",
    uptime: info.uptime || "unknown",
    cpuLoad: info["cpu-load"] != null ? `${info["cpu-load"]}%` : "—"
  };
}

async function provisionRouterUser(router, masterKey, opts) {
  const {
    serviceType = "hotspot",
    username,
    password,
    profile = "default",
    limitUptime = "",
    limitBytesTotal = 0,
    comment = "Carltech Billing",
    disabled = false
  } = opts;

  if (!router || router.api_type === "mock") {
    return { ok: true, simulated: true, message: `Provisioned ${serviceType} user ${username} on simulator.` };
  }

  const routerPass = getRouterPassword(router, masterKey);
  if (router.api_type === "rest") {
    if (serviceType === "pppoe") {
      const existing = await callRestApi(router, routerPass, "GET", `/ppp/secret?name=${encodeURIComponent(username)}`);
      const payload = {
        name: username,
        password,
        service: "pppoe",
        profile: profile || router.pppoe_profile || "default",
        disabled: disabled ? "true" : "false",
        comment
      };
      if (Array.isArray(existing) && existing[0]?.[".id"]) {
        await callRestApi(router, routerPass, "PATCH", `/ppp/secret/${existing[0][".id"]}`, payload);
      } else {
        await callRestApi(router, routerPass, "PUT", "/ppp/secret", payload);
      }
      return { ok: true, simulated: false };
    }

    const existing = await callRestApi(router, routerPass, "GET", `/ip/hotspot/user?name=${encodeURIComponent(username)}`);
    const payload = {
      name: username,
      password,
      profile: profile || router.hotspot_profile || "default",
      disabled: disabled ? "true" : "false",
      comment
    };
    if (limitUptime) payload["limit-uptime"] = limitUptime;
    if (limitBytesTotal > 0) payload["limit-bytes-total"] = String(limitBytesTotal);
    if (Array.isArray(existing) && existing[0]?.[".id"]) {
      await callRestApi(router, routerPass, "PATCH", `/ip/hotspot/user/${existing[0][".id"]}`, payload);
    } else {
      await callRestApi(router, routerPass, "PUT", "/ip/hotspot/user", payload);
    }
    return { ok: true, simulated: false };
  }

  // Binary API
  if (serviceType === "pppoe") {
    const [existing] = await runBinaryApi(router, routerPass, [["/ppp/secret/print", `?name=${username}`]]);
    if (existing?.[0]?.[".id"]) {
      await runBinaryApi(router, routerPass, [
        [
          "/ppp/secret/set",
          `=.id=${existing[0][".id"]}`,
          `=password=${password}`,
          `=profile=${profile || router.pppoe_profile || "default"}`,
          `=disabled=${disabled ? "yes" : "no"}`,
          `=comment=${comment}`
        ]
      ]);
    } else {
      await runBinaryApi(router, routerPass, [
        [
          "/ppp/secret/add",
          `=name=${username}`,
          `=password=${password}`,
          "=service=pppoe",
          `=profile=${profile || router.pppoe_profile || "default"}`,
          `=disabled=${disabled ? "yes" : "no"}`,
          `=comment=${comment}`
        ]
      ]);
    }
    return { ok: true, simulated: false };
  }

  const [existing] = await runBinaryApi(router, routerPass, [["/ip/hotspot/user/print", `?name=${username}`]]);
  const args = [
    `=password=${password}`,
    `=profile=${profile || router.hotspot_profile || "default"}`,
    `=disabled=${disabled ? "yes" : "no"}`,
    `=comment=${comment}`
  ];
  if (limitUptime) args.push(`=limit-uptime=${limitUptime}`);
  if (limitBytesTotal > 0) args.push(`=limit-bytes-total=${limitBytesTotal}`);

  if (existing?.[0]?.[".id"]) {
    await runBinaryApi(router, routerPass, [["/ip/hotspot/user/set", `=.id=${existing[0][".id"]}`, ...args]]);
  } else {
    await runBinaryApi(router, routerPass, [["/ip/hotspot/user/add", `=name=${username}`, ...args]]);
  }
  return { ok: true, simulated: false };
}

async function fetchActiveRouterSessions(router, masterKey) {
  if (!router || router.api_type === "mock") {
    return null; // Mock mode uses local DB sessions directly
  }
  const password = getRouterPassword(router, masterKey);
  const normalize = (rows, serviceType) =>
    (Array.isArray(rows) ? rows : []).map((r) => ({
      routerRefId: r[".id"] || "",
      username: r.user || r.name || "",
      serviceType,
      ipAddress: r.address || "",
      macAddress: r["mac-address"] || r["caller-id"] || "",
      uptime: r.uptime || "0s",
      bytesIn: Number(r["bytes-in"] || 0),
      bytesOut: Number(r["bytes-out"] || 0)
    }));

  if (router.api_type === "rest") {
    const [hs, ppp] = await Promise.all([
      callRestApi(router, password, "GET", "/ip/hotspot/active").catch(() => []),
      callRestApi(router, password, "GET", "/ppp/active").catch(() => [])
    ]);
    return [...normalize(hs, "hotspot"), ...normalize(ppp, "pppoe")];
  }

  const [hs, ppp] = await runBinaryApi(router, password, [["/ip/hotspot/active/print"], ["/ppp/active/print"]]);
  return [...normalize(hs, "hotspot"), ...normalize(ppp, "pppoe")];
}

async function disconnectRouterUser(router, masterKey, { username, serviceType = "hotspot" }) {
  if (!router || router.api_type === "mock") {
    return { ok: true, simulated: true };
  }
  const password = getRouterPassword(router, masterKey);
  if (router.api_type === "rest") {
    const path = serviceType === "pppoe" ? "/ppp/active" : "/ip/hotspot/active";
    const field = serviceType === "pppoe" ? "name" : "user";
    const active = await callRestApi(router, password, "GET", `${path}?${field}=${encodeURIComponent(username)}`);
    for (const item of Array.isArray(active) ? active : []) {
      if (item[".id"]) await callRestApi(router, password, "DELETE", `${path}/${item[".id"]}`);
    }
    return { ok: true, simulated: false };
  }

  const path = serviceType === "pppoe" ? "/ppp/active" : "/ip/hotspot/active";
  const field = serviceType === "pppoe" ? "name" : "user";
  const [active] = await runBinaryApi(router, password, [[`${path}/print`, `?${field}=${username}`]]);
  for (const item of active || []) {
    if (item[".id"]) await runBinaryApi(router, password, [[`${path}/remove`, `=.id=${item[".id"]}`]]);
  }
  return { ok: true, simulated: false };
}

function generateRouterOsScript({ router, billingHost }) {
  const hostUrl = billingHost || "https://billing.carltech.local";
  const parsed = new URL(hostUrl);
  const hsProfile = router?.hotspot_profile || "ct-hotspot";
  const pppProfile = router?.pppoe_profile || "ct-pppoe";
  return `# Carltech Wi-Fi Billing — MikroTik RouterOS Setup Script
# Router: ${router?.name || "Hotspot Gateway"} (${router?.host || "192.168.88.1"})

# 1. Create dedicated API user for Carltech Billing
/user group add name=carltech-api policy=read,write,api,rest-api,sensitive,!local,!telnet,!ssh,!ftp,!reboot,!policy,!test,!winbox,!password,!web,!sniff,!romon
/user add name=carltech-billing group=carltech-api password="CHANGE_THIS_STRONG_PASSWORD" comment="Carltech Billing Connector"

# 2. Enable RouterOS v7 REST API (HTTPS) or Binary API
/ip service set www-ssl disabled=no port=443
/ip service set api-ssl disabled=no port=8729

# 3. Allow billing server & M-PESA domains in Hotspot Walled Garden
/ip hotspot walled-garden ip add action=accept dst-host=${parsed.hostname} comment="Carltech Billing Portal"
/ip hotspot walled-garden add action=accept dst-host=*.safaricom.co.ke comment="M-PESA Daraja"

# 4. Hotspot & PPPoE User Profiles
/ip hotspot user profile add name=${hsProfile} shared-users=2 rate-limit=10M/10M keepalive-timeout=2m
/ppp profile add name=${pppProfile} local-address=10.10.0.1 rate-limit=10M/10M only-one=yes

# 5. Point Hotspot login page to ${hostUrl}/connect.html (upload login.html redirect)
# Done! Paste credentials into Carltech Admin -> Routers.`;
}

module.exports = {
  testRouterConnection,
  provisionRouterUser,
  fetchActiveRouterSessions,
  disconnectRouterUser,
  generateRouterOsScript
};

