/**
 * CAMPAIGN.js
 * Handles account retrieval and campaign execution triggers
 */

/**
 * Append an entry to the campaign's status audit trail. Every writer of the
 * campaigns sheet `status` column (GAS and engine) must call this so a mid-run
 * pause can be attributed. Kept to 20 entries and best-effort only.
 */
function auditCampaignStatus(campaignId, status, writer, settingsObj) {
  try {
    var obj = settingsObj;
    if (!obj) {
      var res = getRowsByColumn("campaigns", "campaignId", campaignId);
      if (!res || !res.success || !res.count) return;
      var h = res.headers || [];
      var si = h.indexOf("settings");
      var raw = si !== -1 ? res.data[0][si] : null;
      obj = typeof raw === "string" ? JSON.parse(raw || "{}") : (raw || {});
    }
    var trail = (obj && Array.isArray(obj.statusAudit)) ? obj.statusAudit.slice(-19) : [];
    trail.push({
      at: new Date().toISOString(),
      status: String(status || ""),
      writer: String(writer || "gas"),
    });
    obj.statusAudit = trail;
    if (!settingsObj) {
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, { settings: JSON.stringify(obj) });
    }
    return obj;
  } catch (e) {
    Logger.log("[auditCampaignStatus] failed for " + campaignId + ": " + e.message);
    return settingsObj || {};
  }
}

/**
 * Resolve the best available engine URL for a given API path.
 * Uses getBestServerlessEndpoint to pick from the "links" sheet,
 * falling back to CONFIG.EXTERNAL_API if nothing is available.
 * @param {string} path - API path suffix (e.g. "/api/pipeline-orchestrator")
 * @param {string} [requestingPlatform] - severlessPlatform filter (e.g. 'GMAIL', 'TIKTOK')
 * @param {string} [requestingServerType] - severlessType filter (EMAIL|SOCIAL|BANK). Omit = no type filter.
 * @returns {string} Full URL to call
 */
function resolveEngineUrl(path, requestingPlatform, requestingServerType) {
  try {
    // Log links sheet state for diagnostics
    try {
      var lr = getAllRows(CONFIG.SHEET_NAME.LINKS);
      if (lr && lr.success && lr.data) {
        var h = lr.headers;
        var urlI = h.indexOf('severlessURL');
        var statusI = h.indexOf('severlessStatus');
        var catI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesscategory'; });
        var typeI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesstype'; });
        var platI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlessplatform'; });
        lr.data.forEach(function(row) {
          Logger.log('[resolveEngineUrl] LINKS ROW: url=' + (urlI!==-1?row[urlI]:'') + ' status=' + (statusI!==-1?row[statusI]:'') + ' cat=' + (catI!==-1?row[catI]:'') + ' type=' + (typeI!==-1?row[typeI]:'') + ' plat=' + (platI!==-1?row[platI]:''));
        });
      }
    } catch (logErr) { Logger.log('[resolveEngineUrl] links log error: ' + logErr.message); }
    var best = getBestServerlessEndpoint(null, CONFIG.EXTERNAL_API, null, 'CAMPAIGN', requestingPlatform || '', requestingServerType || '');
    Logger.log('[resolveEngineUrl] requestingPlatform=' + (requestingPlatform||'') + ' requestingServerType=' + (requestingServerType||'') + ' result=' + (best ? JSON.stringify(best) : 'null'));
    if (best && best.severlessURL) {
      var base = String(best.severlessURL).replace(/\/+$/, '');
      return base + path;
    }
    // No eligible server for requested category/type/platform. Do NOT fall back to a random/unrelated server.
    Logger.log('[resolveEngineUrl] no eligible CAMPAIGN server for platform=' + (requestingPlatform || '') + ' type=' + (requestingServerType || ''));
    return '';
  } catch (e) {
    Logger.log('[resolveEngineUrl] selection error (no fallback to unrelated server): ' + e.message);
    return '';
  }
}

/**
 * Map a campaign channel to a severlessType filter value.
 * Unknown/absent channel ΓåÆ '' (no type filter = legacy selection behavior).
 */
function channelToServerType(channel) {
  if (channel === 'social') return 'SOCIAL';
  if (channel === 'bank') return 'BANK';
  if (channel === 'email') return 'EMAIL';
  return '';
}

/**
 * Group campaign accounts by the engine instance that owns each session.
 * accountId ΓåÆ hub row ΓåÆ browserId ΓåÆ cookie-row `server` column. Servers that
 * are not ACTIVE in the links sheet (or unmatched) go to the fallback bucket.
 * @param {string[]} accountIds - hub submissionIds
 * @returns {{ groups: Object, fallbackIds: string[] }}
 *   groups: { [serverBaseUrl]: { serverUrl, accountIds } } ΓÇö active servers only
 *   fallbackIds: accounts with no/inactive server ΓåÆ resolveEngineUrl fleet
 */
/**
 * Eligibility check for a scoped (cookie-stamped) server against the requested
 * workload. Mirrors the category/type/platform filters in getBestServerlessEndpoint.
 * Returns { eligible, reason }.
 */
function isScopedServerEligible(linkInfo, requestingCategory, requestingPlatform, requestingServerType) {
  if (!linkInfo) return { eligible: true, reason: "no link info (unmatched)" };
  var reqCats = String(requestingCategory || "CAMPAIGN").trim();
  var reqTypes = String(requestingServerType || "").trim();
  var reqPlats = String(requestingPlatform || "").trim();

  if (reqCats) {
    var serverCats = splitRoutingValues(linkInfo.category || "");
    var requestCats = splitRoutingValues(reqCats);
    var catMatch = requestCats.some(function(rc) { return serverCats.indexOf(rc) !== -1; });
    if (!catMatch) {
      return { eligible: false, reason: "category mismatch (server=" + (linkInfo.category || "") + " requested=" + reqCats + ")" };
    }
  }
  if (reqTypes) {
    var serverTypes = splitRoutingValues(linkInfo.type || "");
    var requestTypes = splitRoutingValues(reqTypes);
    var typeMatch = requestTypes.some(function(rt) { return serverTypes.indexOf(rt) !== -1; });
    if (!typeMatch) {
      return { eligible: false, reason: "type mismatch (server=" + (linkInfo.type || "") + " requested=" + reqTypes + ")" };
    }
  }
  if (reqPlats) {
    var serverPlats = splitRoutingValues(linkInfo.platform || "");
    var requestPlats = splitRoutingValues(reqPlats);
    var platMatch = requestPlats.some(function(rp) { return serverPlats.indexOf(rp) !== -1; });
    if (!platMatch) {
      return { eligible: false, reason: "platform mismatch (server=" + (linkInfo.platform || "") + " requested=" + reqPlats + ")" };
    }
  }
  return { eligible: true, reason: "eligible" };
}

/**
 * Derive an effective routing platform for a single account (cookie/hub), used
 * when no explicit platform is supplied to resolveServerGroupsForAccounts.
 */
function deriveAccountRoutingPlatform(id) {
  try {
    // Try submissionId first, then browserId (campaign accounts may be stored as either).
    var lookups = [
      { col: "submissionId", val: id },
      { col: "browserId", val: id }
    ];
    for (var li = 0; li < lookups.length; li++) {
      var res = getRowsByColumn("hub", lookups[li].col, lookups[li].val);
      if (res && res.success && res.count > 0) {
        var h = res.headers || [];
        var bIdx = h.indexOf("browserId");
        var browserId = bIdx !== -1 ? String(res.data[0][bIdx] || "").trim() : String(id || "").trim();
        if (browserId && typeof getPlatformForBrowserId === "function") {
          var cp = String(getPlatformForBrowserId(browserId) || "").trim();
          if (cp) return cp;
        }
        // Also check cookie sheet directly for platform
        try {
          var cookieRes = getRowsByColumn(CONFIG.SHEET_NAME.COOKIE, "browserId", browserId);
          if (cookieRes && cookieRes.success && cookieRes.count > 0) {
            var ch = cookieRes.headers || [];
            var plIdx = ch.indexOf("platform");
            if (plIdx !== -1 && cookieRes.data[0][plIdx]) {
              var cp2 = String(cookieRes.data[0][plIdx]).trim();
              if (cp2) return cp2;
            }
          }
        } catch (ce) {}
        var pIdx = h.indexOf("platform");
        if (pIdx !== -1 && res.data[0][pIdx]) return String(res.data[0][pIdx]).trim();
        var tIdx = h.indexOf("type");
        if (tIdx !== -1 && res.data[0][tIdx]) return String(res.data[0][tIdx]).trim();
      }
    }
  } catch (e) {}
  // If id itself looks like a browserId, check cookie sheet directly.
  try {
    if (String(id || "").indexOf("browser-") === 0) {
      var cookieRes2 = getRowsByColumn(CONFIG.SHEET_NAME.COOKIE, "browserId", id);
      if (cookieRes2 && cookieRes2.success && cookieRes2.count > 0) {
        var ch2 = cookieRes2.headers || [];
        var plIdx2 = ch2.indexOf("platform");
        if (plIdx2 !== -1 && cookieRes2.data[0][plIdx2]) {
          var cp3 = String(cookieRes2.data[0][plIdx2]).trim();
          if (cp3) return cp3;
        }
      }
      if (typeof getPlatformForBrowserId === "function") {
        var cp4 = String(getPlatformForBrowserId(id) || "").trim();
        if (cp4) return cp4;
      }
    }
  } catch (e2) {}
  return "";
}

function resolveServerGroupsForAccounts(accountIds, options) {
  options = options || {};
  var requestingCategory = (options.requestingCategory !== undefined && options.requestingCategory !== null)
    ? String(options.requestingCategory).trim() : "CAMPAIGN";
  var requestingPlatform0 = String(options.requestingPlatform || "").trim();
  var requestingServerType0 = String(options.requestingServerType || "").trim();

  const groups = {};
  const fallbackIds = [];
  if (!accountIds || accountIds.length === 0) return { groups: groups, fallbackIds: fallbackIds };

  // Invalidate links cache first so we always read fresh status/eligibility data
  // (prevents stale ACTIVE/FAILED state from routing to dead servers like ngrok).
  // Links sheet lookup for the status check (bypass cache entirely to avoid stale server state).
  // Health is NOT a routing criterion — status only. Also capture category/type/platform
  // so the scoped path can enforce eligibility (not just status).
  let linksByUrl = {};
  try {
    const linksResult = getAllRows(CONFIG.SHEET_NAME.LINKS);
    if (linksResult.success && linksResult.data) {
      const h = linksResult.headers;
      const urlIdx = h.indexOf('severlessURL');
      const statusIdx = h.indexOf('severlessStatus');
      const healthIdx = h.indexOf('severlessHealth');
      const catIdx = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesscategory'; });
      const typeIdx = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesstype'; });
      const platIdx = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlessplatform'; });
      if (urlIdx !== -1) {
        linksResult.data.forEach(function (row) {
          const url = String(row[urlIdx] || '').trim().replace(/\/+$/, '');
          if (!url) return;
          const status = statusIdx !== -1 ? String(row[statusIdx] || '').trim().toUpperCase() : 'ACTIVE';
          const health = healthIdx !== -1 ? String(row[healthIdx] || '').trim().toUpperCase() : '';
          const category = catIdx !== -1 ? String(row[catIdx] || '').trim() : '';
          const type = typeIdx !== -1 ? String(row[typeIdx] || '').trim() : '';
          const platform = platIdx !== -1 ? String(row[platIdx] || '').trim() : '';
          linksByUrl[url] = { active: (status === 'ACTIVE'), status: status, health: health, category: category, type: type, platform: platform };
        });
      }
    }
  } catch (linkErr) {
    Logger.log("resolveServerGroupsForAccounts: links sheet read failed (non-fatal): " + linkErr.message);
  }

  var unmatchedPingCache = {};
  var cleanedCookieServers = {};
  function clearStaleCookieServer(browserId, staleUrl, reason) {
    if (!browserId || !staleUrl) return;
    var key = browserId + "|" + staleUrl;
    if (cleanedCookieServers[key]) return;
    cleanedCookieServers[key] = true;
    try {
      setMultipleCellDataByColumnSearch(CONFIG.SHEET_NAME.COOKIE, "browserId", browserId, { server: "" });
      Logger.log("resolveServerGroupsForAccounts: cleared stale cookie server for " + browserId + " (" + staleUrl + ") reason=" + reason);
    } catch (ce) {
      Logger.log("resolveServerGroupsForAccounts: failed to clear cookie server for " + browserId + " (non-fatal): " + ce.message);
    }
  }

  accountIds.forEach(function (id) {
    var serverUrl = null;
    var browserId = "";
    try {
      var res = getRowsByColumn("hub", "submissionId", id);
      if (res.success && res.count > 0) {
        browserId = String(res.data[0][res.headers.indexOf("browserId")] || "").trim();
        if (browserId) serverUrl = getServerForBrowserId(browserId);
      }
    } catch (rowErr) {
      Logger.log("resolveServerGroupsForAccounts: lookup failed for " + id + " (non-fatal): " + rowErr.message);
    }

    Logger.log("resolveServerGroupsForAccounts: account=" + id + " browserId=" + browserId + " cookieServer=" + (serverUrl || "(none)") + " linksByUrlKeys=" + Object.keys(linksByUrl).join(","));
    if (serverUrl) {
      Logger.log("resolveServerGroupsForAccounts: linkInfo for " + serverUrl + " = " + JSON.stringify(linksByUrl[serverUrl] || null));
    }

    if (!serverUrl) {
      fallbackIds.push(id);
      return;
    }

    // Effective platform for this account (explicit override, else derived from cookie/hub).
    var acctPlatform = requestingPlatform0 || deriveAccountRoutingPlatform(id);
    var acctType = requestingServerType0;

    var linkInfo = linksByUrl[serverUrl] || null;
    if (linkInfo) {
      if (linkInfo.active) {
        // Eligibility gate: an ACTIVE server must also serve the requested
        // workload (category/type/platform). Prevents routing a CAMPAIGN task to
        // a LINK-only or wrong-platform server (e.g. serverless2) just because
        // its cookie stamp + ACTIVE status looked trustworthy.
        var elig = isScopedServerEligible(linkInfo, requestingCategory, acctPlatform, acctType);
        if (!elig.eligible) {
          Logger.log("resolveServerGroupsForAccounts: " + id + " -> " + serverUrl + " ACTIVE in links but INELIGIBLE (" + elig.reason + "), clearing stamp and using fallback");
          clearStaleCookieServer(browserId, serverUrl, "active-but-ineligible");
          fallbackIds.push(id);
          return;
        }
        // Status ACTIVE in links, but verify reachability on-demand (handles stale/dead URLs still marked ACTIVE).
        if (!unmatchedPingCache.hasOwnProperty(serverUrl)) {
          var lp = pingEngineServer(serverUrl);
          unmatchedPingCache[serverUrl] = { ok: !lp.definiteDown, reason: lp.reason || (!lp.definiteDown ? "reachable" : "unreachable") };
          Logger.log("resolveServerGroupsForAccounts: probed ACTIVE links server " + serverUrl + " -> " + (unmatchedPingCache[serverUrl].ok ? "ok" : ("down: " + unmatchedPingCache[serverUrl].reason)));
          if (lp.definiteDown) {
            try { markLinkServerUnhealthy(serverUrl, lp.reason || "definiteDown"); } catch (me) {}
          }
        }
        if (unmatchedPingCache[serverUrl].ok) {
          if (!groups[serverUrl]) groups[serverUrl] = { serverUrl: serverUrl, accountIds: [] };
          groups[serverUrl].accountIds.push(id);
        } else {
          Logger.log("resolveServerGroupsForAccounts: " + id + " -> " + serverUrl + " ACTIVE in links but unreachable (" + unmatchedPingCache[serverUrl].reason + "), clearing stamp and using fallback");
          clearStaleCookieServer(browserId, serverUrl, "active-but-unreachable");
          fallbackIds.push(id);
        }
      } else {
        // Matched but not ACTIVE in links (e.g. FAILED/blank) -> fallback fleet and self-heal stale stamp.
        Logger.log("resolveServerGroupsForAccounts: " + id + " -> " + serverUrl + " not active in links (status=" + linkInfo.status + "), clearing stamp and using fallback");
        clearStaleCookieServer(browserId, serverUrl, "inactive-in-links");
        fallbackIds.push(id);
      }
      return;
    }

    // Unmatched/stale URL (not in links sheet): NEVER trust it, even if ping returns 200.
    // A cookie-stamped server not present in the links sheet is by definition stale/unverified.
    // Clear the stamp and route to fallback (which uses eligibility-filtered links sheet).
    Logger.log("resolveServerGroupsForAccounts: " + id + " -> server " + serverUrl + " NOT in links sheet (unmatched/stale), clearing stamp and using fallback");
    clearStaleCookieServer(browserId, serverUrl, "unmatched-not-in-links");
    fallbackIds.push(id);
  });

  Logger.log("resolveServerGroupsForAccounts: " + accountIds.length + " account(s) ΓåÆ " +
    Object.keys(groups).length + " active server(s), " + fallbackIds.length + " fallback");
  return { groups: groups, fallbackIds: fallbackIds };
}

/**
 * True when a UrlFetchApp error is a read/deadline timeout (meaning the engine
 * accepted the connection and is still executing a long campaign run).
 */
function isFetchTimeoutError(err) {
  var msg = err && err.message ? String(err.message) : String(err || "");
  return /timed?\s*out|SocketTimeoutException|deadline/i.test(msg);
}

/**
 * Fast liveness ping against an engine base URL (/api/serverless-self?ping=1).
 * Distinguishes a dead/offline server (HTTP 404/502/503/504/521/530 or DNS/conn
 * refused) from a reachable server, and returns activeCampaignIds when present.
 * @param {string} baseUrl - Engine base URL (without path)
 * @param {string} [campaignId] - Optional campaignId to check in activeCampaignIds
 * @returns {{ reachable: boolean, definiteDown: boolean, timeout?: boolean, activeCampaignIds?: string[]|null, isCampaignActive?: boolean, reason?: string }}
 */
function pingEngineServer(baseUrl, campaignId) {
  if (!baseUrl) {
    return { reachable: false, definiteDown: true, reason: "No engine URL configured" };
  }
  var cleanBase = String(baseUrl).replace(/\/+$/, "");
  var pingUrl = cleanBase + "/api/serverless-self?ping=1" + (campaignId ? ("&campaignId=" + encodeURIComponent(campaignId)) : "");
  try {
    var resp = UrlFetchApp.fetch(pingUrl, {
      method: "GET",
      headers: { "ngrok-skip-browser-warning": "true" },
      muteHttpExceptions: true,
      timeout: 8000
    });
    var code = resp.getResponseCode();
    var text = resp.getContentText() || "";
    var parsed = null;
    try { parsed = JSON.parse(text); } catch (parseErr) {}

    if (code >= 200 && code < 300 && parsed && (parsed.alive === true || parsed.checks !== undefined)) {
      var activeIds = Array.isArray(parsed.activeCampaignIds) ? parsed.activeCampaignIds.map(String) : null;
      var isAct = campaignId && activeIds ? (activeIds.indexOf(String(campaignId).trim()) !== -1) : parsed.isCampaignActive;
      return {
        reachable: true,
        definiteDown: false,
        activeCampaignIds: activeIds,
        isCampaignActive: isAct
      };
    }
    // Older /api/serverless-self builds return 409 JSON when hostMatchedLinksRow=false on local/dev
    if (code === 409 && parsed && (parsed.alive === true || parsed.checks !== undefined)) {
      var activeIds409 = Array.isArray(parsed.activeCampaignIds) ? parsed.activeCampaignIds.map(String) : null;
      var isAct409 = campaignId && activeIds409 ? (activeIds409.indexOf(String(campaignId).trim()) !== -1) : parsed.isCampaignActive;
      return {
        reachable: true,
        definiteDown: false,
        activeCampaignIds: activeIds409,
        isCampaignActive: isAct409
      };
    }
    return {
      reachable: false,
      definiteDown: true,
      reason: "Engine server returned HTTP " + code
    };
  } catch (e) {
    if (isFetchTimeoutError(e)) {
      return {
        reachable: false,
        definiteDown: false,
        timeout: true,
        reason: "Engine ping timed out"
      };
    }
    return {
      reachable: false,
      definiteDown: true,
      reason: "Engine server unreachable: " + e.message
    };
  }
}

/**
 * Retry an engine ping a few times before concluding the server is down.
 * Apps Script UrlFetchApp can transiently fail (cold tunnel, brief 5xx, DNS)
 * even when the engine is perfectly alive. Return the first success, preferring
 * a definitive reachable signal; only report "down" after all attempts fail.
 * @param {string} baseUrl
 * @param {string} [campaignId]
 * @param {number} [attempts]
 * @returns {Object} same shape as pingEngineServer
 */
function pingEngineServerWithRetry(baseUrl, campaignId, attempts) {
  var tries = attempts || 3;
  var last = null;
  for (var i = 0; i < tries; i++) {
    var p = pingEngineServer(baseUrl, campaignId);
    last = p;
    if (p && p.reachable) return p; // definitive live signal
    // Wait before retrying so a cold tunnel/warm-up has time to respond.
    if (i < tries - 1) {
      try { Utilities.sleep(1500 * (i + 1)); } catch (e) {}
    }
  }
  return last || { reachable: false, definiteDown: true, reason: "no ping result" };
}

/**
 * Fire-and-forget dispatch to a specific engine instance (GAS 6-min limit ΓÇö
 * campaign runs are long; we only need the engine to pick the job up).
 * @param {string} url - Full engine URL
 * @param {Object} payload - Request body
 * @param {string} label - Log label
 * @returns {{ ok: boolean, error?: string }}
 */
/**
 * Best-effort: mark a links-sheet server as unhealthy when unreachable from GAS.
 * IMPORTANT: GAS runs remotely and cannot tell whether localhost is alive behind a
 * dead/rotated tunnel, so remote-unreachable MUST NOT force severlessStatus=FAILED
 * (routing criterion). Instead we mark health DOWN and let local startup/healer
 * reconcile status (ACTIVE when healthy, FAILED only when localhost is truly down).
 */
function markLinkServerUnhealthy(baseUrl, reason) {
  if (!baseUrl) return;
  var base = String(baseUrl).trim().replace(/\/+$/, "");
  if (!base || !base.startsWith("http")) return;
  var candidates = [base, base + "/"];
  var why = String(reason || "unreachable");
  for (var i = 0; i < candidates.length; i++) {
    try {
      // Do NOT set severlessStatus=FAILED here: tunnel-only outages must remain
      // recoverable by local tunnel-healer/sync-tunnels without manual intervention.
      setMultipleCellDataByColumnSearch(CONFIG.SHEET_NAME.LINKS, "severlessURL", candidates[i], {
        severlessHealth: "DOWN",
        severlessHealthReason: why,
        severlessHealthCheckedAt: new Date().toISOString()
      });
      Logger.log("[markLinkServerUnhealthy] marked health=DOWN (status unchanged) " + candidates[i] + " reason=" + why);
    } catch (e) {
      // non-fatal; row may not exist for this exact string form
    }
  }
}

function fireEngineTrigger(url, payload, label) {
  try {
    var baseUrl = String(url).replace(/\/api\/[^/]+$/, "");
    var ping = pingEngineServer(baseUrl);
    if (ping.definiteDown) {
      if (typeof markLinkServerUnhealthy === "function") {
        try { markLinkServerUnhealthy(baseUrl, ping.reason || "definiteDown"); } catch (e) {}
      }
      Logger.log("[fireEngineTrigger] " + label + " -> " + baseUrl + " offline: " + ping.reason);
      return { ok: false, error: (ping.reason || "engine offline/unreachable") + " (" + baseUrl + ")" };
    }
    var response = UrlFetchApp.fetch(url, {
      method: 'POST',
      contentType: 'application/json',
      headers: { 'ngrok-skip-browser-warning': 'true' },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
      timeout: 30000
    });
    var code = response.getResponseCode();
    if (code < 200 || code >= 300) {
      var bodySnippet = "";
      try { bodySnippet = String(response.getContentText() || "").slice(0, 120); } catch (e) {}
      Logger.log("[fireEngineTrigger] " + label + " -> " + url + " HTTP " + code + (bodySnippet ? (" body=" + bodySnippet) : ""));
      return { ok: false, error: "HTTP " + code + (bodySnippet ? (" " + bodySnippet) : "") };
    }
    Logger.log("[fireEngineTrigger] " + label + " -> " + url + " dispatched");
    return { ok: true };
  } catch (e) {
    if (isFetchTimeoutError(e)) {
      Logger.log("[fireEngineTrigger] " + label + " -> " + url + " running in background (30s read timeout reached)");
      return { ok: true };
    }
    Logger.log("[fireEngineTrigger] " + label + " -> " + url + " failed: " + e.message);
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * Fan a campaign job out to each owning server (scoped to that server's
 * accounts), plus one fallback call for untagged/inactive-server accounts.
 * @param {string} path - Engine path, e.g. "/api/execute-campaign"
 * @param {Object} basePayload - Shared payload (campaignId, settings, context, ...)
 * @param {string[]} accountIds - Full account list from campaign settings
 * @param {Object} resolveFallback - { platform, serverType } for resolveEngineUrl
 * @returns {Object} { attempted: number, failed: number }
 */
function dispatchCampaignToServers(path, basePayload, accountIds, resolveFallback) {
  const result = { attempted: 0, failed: 0, reasons: [], targets: [] };
  const opts = resolveFallback || {};
  const grouping = resolveServerGroupsForAccounts(accountIds || [], {
    requestingCategory: "CAMPAIGN",
    requestingPlatform: opts.platform || "",
    requestingServerType: opts.serverType || ""
  });

  Object.keys(grouping.groups).forEach(function (serverUrl) {
    const group = grouping.groups[serverUrl];
    const scopedPayload = Object.assign({}, basePayload, {
      accountIds: group.accountIds,
      serverScope: serverUrl
    });
    result.attempted++;
    const targetUrl = serverUrl + path;
    result.targets.push(targetUrl);
    const trig = fireEngineTrigger(targetUrl, scopedPayload,
      path + " server=" + serverUrl + " accounts=" + group.accountIds.length);
    if (!trig || !trig.ok) {
      result.failed++;
      result.reasons.push((trig && trig.error) ? (targetUrl + " -> " + trig.error) : (targetUrl + " -> dispatch failed"));
    }
  });

  if (grouping.fallbackIds.length > 0 || Object.keys(grouping.groups).length === 0) {
    // No accounts at all - full-list fallback (legacy single-call behavior)
    const fallbackPayload = (accountIds && accountIds.length > 0 && grouping.fallbackIds.length > 0)
      ? Object.assign({}, basePayload, { accountIds: grouping.fallbackIds, serverScope: "fallback" })
      : basePayload;

    // Use ONLY the eligibility-aware resolved endpoint for the requested CAMPAIGN/type/platform.
    // Never add arbitrary "other active" servers (would bypass category/type/platform).
    let candidates = [];
    try {
      const resolvedUrl = resolveEngineUrl(path, (resolveFallback && resolveFallback.platform) || "", (resolveFallback && resolveFallback.serverType) || "");
      if (resolvedUrl) {
        const resolvedBase = String(resolvedUrl).replace(/\/api\/[^/]+$/, "").replace(/\/+$/, "");
        if (resolvedBase && resolvedBase.startsWith("http")) candidates.push(resolvedBase);
      } else {
        Logger.log("[dispatchCampaignToServers] no eligible CAMPAIGN server for fallback (platform=" + ((resolveFallback && resolveFallback.platform) || "") + ", type=" + ((resolveFallback && resolveFallback.serverType) || "") + ")");
      }
    } catch (re) {
      Logger.log("[dispatchCampaignToServers] resolveEngineUrl failed: " + re.message);
    }

    if (candidates.length === 0) {
      result.attempted++;
      result.failed++;
      result.reasons.push("no eligible engine server for requested campaign category/type/platform (not routing to unrelated servers)");
      Logger.log("[dispatchCampaignToServers] refusing to dispatch " + path + " - no eligible server");
      return result;
    }

    result.attempted++;
    var dispatched = false;
    var sawTimeout = false;
    for (var ci = 0; ci < candidates.length; ci++) {
      var baseUrl = candidates[ci];
      var url = baseUrl + path;
      result.targets.push(url);
      try {
        var ping = pingEngineServer(baseUrl);
        if (ping.definiteDown) {
          const reason = ping.reason || "engine offline/unreachable";
          if (typeof markLinkServerUnhealthy === "function") {
            try { markLinkServerUnhealthy(baseUrl, reason); } catch (e) {}
          }
          result.reasons.push(baseUrl + " -> " + reason);
          Logger.log("[dispatchCampaignToServers] fallback candidate offline (" + baseUrl + "): " + reason);
          continue;
        }
        const response = UrlFetchApp.fetch(url, {
          method: "POST",
          contentType: "application/json",
          headers: { "ngrok-skip-browser-warning": "true" },
          payload: JSON.stringify(fallbackPayload),
          muteHttpExceptions: true,
          timeout: 60000
        });
        const code = response.getResponseCode();
        if (code >= 200 && code < 300) {
          dispatched = true;
          Logger.log("[dispatchCampaignToServers] fallback dispatched via " + baseUrl);
          break;
        }
        let bodySnippet = "";
        try { bodySnippet = String(response.getContentText() || "").slice(0, 120); } catch (e) {}
        const reason = "HTTP " + code + (bodySnippet ? (" " + bodySnippet) : "");
        result.reasons.push(url + " -> " + reason);
        Logger.log("[dispatchCampaignToServers] fallback HTTP " + code + " for " + path + " via " + baseUrl + (bodySnippet ? (" body=" + bodySnippet) : ""));
      } catch (e) {
        if (isFetchTimeoutError(e)) {
          sawTimeout = true;
          dispatched = true; // running in background
          Logger.log("[dispatchCampaignToServers] fallback running in background for " + path + " via " + baseUrl + " (60s read timeout reached)");
          break;
        } else {
          const reason = e && e.message ? e.message : String(e);
          result.reasons.push(url + " -> " + reason);
          Logger.log("[dispatchCampaignToServers] fallback failed for " + path + " via " + baseUrl + ": " + reason);
        }
      }
    }
    if (!dispatched) {
      result.failed++;
    }
  }

  return result;
}

/**
 * Fetch the engine with JSON parse guard and ngrok skip header.
 * @param {string} url - Full URL to call
 * @param {Object} payload - Request body
 * @returns {{ responseCode: number, body: Object }} Parsed response
 */
function fetchEngineJson(url, payload) {
  var options = {
    method: 'post',
    contentType: 'application/json',
    headers: { 'ngrok-skip-browser-warning': 'true' },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  var response = UrlFetchApp.fetch(url, options);
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code < 200 || code >= 300) {
    return { responseCode: code, body: { success: false, error: 'Engine returned HTTP ' + code, raw: text.substring(0, 500) } };
  }
  try {
    return { responseCode: code, body: JSON.parse(text) };
  } catch (e) {
    return { responseCode: code, body: { success: false, error: 'Invalid JSON from engine', raw: text.substring(0, 500) } };
  }
}

/**
 * Get all social accounts linked to a specific WebFixx project
 * @param {Object} params - Parameters containing projectId
 * @returns {Object} List of accounts with status and basic info
 */
function getProjectAccounts(params) {
  Logger.log("getProjectAccounts called with params: " + JSON.stringify(params));
  var projectIds = params.projectIds;
  if (!projectIds) {
    if (params.projectId) {
      projectIds = [params.projectId];
    } else {
      Logger.log("Error: No projectIds provided");
      return { success: false, error: "projectIds array is required" };
    }
  }

  if (!Array.isArray(projectIds)) projectIds = [projectIds];
  Logger.log("Syncing accounts for project IDs: " + projectIds.join(", "));

  // Load active campaign account IDs to filter out
  var activeAccountIds = {};
  try {
    var campaignsResult = getAllRows("campaigns");
    if (campaignsResult.success) {
      var campHeaders = campaignsResult.headers;
      var statusCol = campHeaders.indexOf("status");
      var settingsCol = campHeaders.indexOf("settings");
      
      if (statusCol !== -1 && settingsCol !== -1) {
        campaignsResult.data.forEach(function(row) {
          var status = row[statusCol];
          if (status && status !== "completed" && status !== "draft" && status !== "failed") {
            var settingsVal = row[settingsCol];
            if (settingsVal) {
              try {
                var settingsObj = typeof settingsVal === "string" ? JSON.parse(settingsVal) : settingsVal;
                var accountsList = settingsObj.accounts || [];
                accountsList.forEach(function(id) {
                  activeAccountIds[id] = true;
                });
              } catch (e) {
                Logger.log("Error parsing settings for active filter in getProjectAccounts: " + e.message);
              }
            }
          }
        });
      }
    }
  } catch (err) {
    Logger.log("Failed to load campaigns for active filtering in getProjectAccounts: " + err.message);
  }

  var allAccounts = [];

  projectIds.forEach(function (pid) {
    Logger.log("Fetching accounts for project: " + pid);
    var hubData = getRowsByColumn("hub", "projectId", pid);
    if (hubData.success) {
      var headers = hubData.headers;
      var submissionIdIndex = headers.indexOf("submissionId");
      var typeIndex = headers.indexOf("type");
      var emailIndex = headers.indexOf("email");
      var statusIndex = headers.indexOf("status");
      var cookieIndex = headers.indexOf("cookieJSON");

      Logger.log("Headers found: " + headers.join(", "));

      if (statusIndex === -1) {
        Logger.log("CRITICAL: 'status' column not found in 'hub' sheet headers.");
        return;
      }

      var accounts = hubData.data.filter(function (row) {
        var rowStatus = row[statusIndex];
        var accountId = row[submissionIdIndex];
        return rowStatus === "COMPLETED" && !activeAccountIds[accountId];
      }).map(function (row) {
        return {
          accountId: row[submissionIdIndex],
          type: row[typeIndex],
          identifier: row[emailIndex],
          status: "COMPLETED",
          projectId: pid,
          hasCookies: row[cookieIndex] ? true : false
        };
      });
      Logger.log("Found " + accounts.length + " COMPLETED and available accounts for project " + pid);
      allAccounts = allAccounts.concat(accounts);
    } else {
      Logger.log("Error fetching rows for project " + pid + ": " + hubData.error);
    }
  });

  Logger.log("Sync complete. Total COMPLETED and available accounts: " + allAccounts.length);
  return {
    success: true,
    data: allAccounts,
    count: allAccounts.length,
    debug: {
      projectIdsSent: projectIds,
      lastSheetHeaders: headers || []
    }
  };
}

function buildCampaignStatsAccounts(accountIds, defaultPlatform, existingStats) {
  var base = (existingStats && typeof existingStats === "object" && !Array.isArray(existingStats))
    ? existingStats
    : { totalActions: 0, interactions: 0, conversions: 0, inbox: 0, accounts: {} };
  if (!base.accounts || typeof base.accounts !== "object") base.accounts = {};
  if (typeof base.totalActions !== "number") base.totalActions = Number(base.interactions) || 0;
  if (typeof base.interactions !== "number") base.interactions = base.totalActions || 0;
  if (typeof base.conversions !== "number") base.conversions = 0;
  if (typeof base.inbox !== "number") base.inbox = 0;

  var ids = Array.isArray(accountIds) ? accountIds : [];
  for (var i = 0; i < ids.length; i++) {
    var aid = String(ids[i] || "").trim();
    if (!aid) continue;
    var identifier = aid;
    var platform = defaultPlatform || "";
    try {
      var hubRes = getRowsByColumn("hub", "submissionId", aid);
      // Social accounts are keyed by browserId in campaign settings/stats ΓÇö
      // retry the lookup so those rows resolve to a real identity too.
      if (!(hubRes.success && hubRes.count > 0)) {
        hubRes = getRowsByColumn("hub", "browserId", aid);
      }
      if (hubRes.success && hubRes.count > 0) {
        var r = hubRes.data[0];
        var h = hubRes.headers;
        var emIdx = h.indexOf("email");
        var unIdx = h.indexOf("username");
        var soIdx = h.indexOf("socials");
        var plIdx = h.indexOf("platform");
        var tyIdx = h.indexOf("type");
        // Prefer the social profile handle (socials[0].username) ΓÇö the
        // self-identifying name ΓÇö then email, then username.
        try {
          if (soIdx !== -1 && r[soIdx]) {
            var socialsArr = typeof r[soIdx] === "string" ? JSON.parse(r[soIdx]) : r[soIdx];
            if (socialsArr && socialsArr[0] && socialsArr[0].username && String(socialsArr[0].username).trim()) {
              identifier = String(socialsArr[0].username).trim();
            }
          }
        } catch (eSocials) {}
        if (identifier === aid) {
          if (emIdx !== -1 && r[emIdx]) identifier = String(r[emIdx]).trim();
          else if (unIdx !== -1 && r[unIdx]) identifier = String(r[unIdx]).trim();
        }
        if (plIdx !== -1 && r[plIdx]) platform = String(r[plIdx]).trim().toLowerCase();
        else if (tyIdx !== -1 && r[tyIdx]) platform = String(r[tyIdx]).trim().toLowerCase();
      }
    } catch (e) {}
    if (!base.accounts[aid]) {
      base.accounts[aid] = {
        identifier: identifier,
        platform: platform,
        total: 0,
        usage: {}
      };
    } else {
      if (identifier && (!base.accounts[aid].identifier || base.accounts[aid].identifier === aid)) {
        base.accounts[aid].identifier = identifier;
      }
      if (platform && !base.accounts[aid].platform) {
        base.accounts[aid].platform = platform;
      }
    }
  }
  return base;
}

function checkAndCompleteExpiredCampaign(campaignId, row, headers) {
  try {
    if (!row || !headers) return false;
    var createdOnIdx = headers.indexOf("createdOn");
    var settingsIdx = headers.indexOf("settings");
    var statusIdx = headers.indexOf("status");
    if (createdOnIdx === -1 || !row[createdOnIdx]) return false;
    var settings = {};
    if (settingsIdx !== -1 && row[settingsIdx]) {
      try {
        settings = typeof row[settingsIdx] === "string" ? JSON.parse(row[settingsIdx]) : (row[settingsIdx] || {});
      } catch (e) {}
    }
    var durationDays = Number(settings.durationDays) || 7;
    var createdOnTime = new Date(row[createdOnIdx]).getTime();
    if (isNaN(createdOnTime) || createdOnTime <= 0) return false;
    var maxDurationMs = durationDays * 24 * 60 * 60 * 1000;
    if (Date.now() - createdOnTime >= maxDurationMs) {
      var curStatus = statusIdx !== -1 ? String(row[statusIdx] || "").trim().toLowerCase() : "";
      if (curStatus !== "completed") {
        setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
          status: "completed",
          updatedOn: new Date().toISOString()
        });
        Logger.log("[checkAndCompleteExpiredCampaign] Campaign " + campaignId + " duration (" + durationDays + "d) elapsed ΓÇö marked completed.");
      }
      return true;
    }
  } catch (e) {
    Logger.log("[checkAndCompleteExpiredCampaign] Error: " + e.message);
  }
  return false;
}

/**
 * Trigger a new campaign execution via the serverless engine
 * @param {Object} params - Campaign parameters (accountIds, strategy, etc)
 * @returns {Object} Execution status
 */
function createNewCampaign(params) {
  try {
    let { projectId, accountIds, strategyContext, status } = params;

    // Normalize accountIds: form-urlencoded may deliver either a comma-joined
    // string ("a,b") or a JSON-stringified array ("[]" / '["a","b"]').
    // Legacy comma-splitting of JSON produced corrupt ids like ["[]"].
    if (typeof accountIds === "string") {
      var normalizedIds = [];
      var trimmedIds = accountIds.trim();
      if (trimmedIds.charAt(0) === "[") {
        try { normalizedIds = JSON.parse(trimmedIds); } catch (e) { normalizedIds = []; }
        if (!Array.isArray(normalizedIds)) normalizedIds = [];
      } else {
        normalizedIds = trimmedIds.split(",");
      }
      accountIds = normalizedIds
        .map(function(id) { return String(id === null || id === undefined ? "" : id).trim(); })
        .filter(function(id) { return id.length > 0 && id.charAt(0) !== "[" && id.charAt(0) !== '"' && id.charAt(0) !== "{"; });
    } else if (!Array.isArray(accountIds)) {
      accountIds = [];
    }

    const campaignId = "CMP-" + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();

    let parsedStrategy = {};
    try {
      parsedStrategy = typeof strategyContext === "string" ? JSON.parse(strategyContext) : (strategyContext || {});
    } catch (e) {
      parsedStrategy = { body: strategyContext };
    }

    // Gate maximum accounts per campaign (from SETTINGS sheet maxAccountsPerCampaign, default 5)
    var maxAccountsSetting = getSettingValue("maxAccountsPerCampaign");
    var maxAllowedAccounts = maxAccountsSetting ? parseInt(maxAccountsSetting, 10) : 1;
    if (isNaN(maxAllowedAccounts) || maxAllowedAccounts <= 0) maxAllowedAccounts = 1;
    if (accountIds && accountIds.length > maxAllowedAccounts) {
      return {
        success: false,
        error: "Cannot add more than " + maxAllowedAccounts + " account(s) to a campaign. You selected " + accountIds.length + "."
      };
    }

    // Feature gate: campaign creation
    const gateCampaign = requireSetting("allowCampaignCreation", "campaign creation");
    if (gateCampaign) return gateCampaign;
    // Feature gate: social channel campaigns require allowInteraction
    const gateChannel = (parsedStrategy.channel || "email");
    if (gateChannel === "social") {
      const gateInteraction = requireSetting("allowInteraction", "social interaction");
      if (gateInteraction) return gateInteraction;
    }

    // Determine initial campaign status
    const initialStatus = status || "running";

    // Allow drafts without a projectId (created from CSV upload before project selection)
    if (!projectId && initialStatus !== "draft") {
      return { success: false, error: "Missing required campaign parameters" };
    }
    projectId = projectId || "";

    // If fileContent is provided, decode and store in Drive, then set fileUrl
    var fileUrl = parsedStrategy.fileUrl || "";
    if (params.fileContent) {
      try {
        Logger.log("[createNewCampaign] Storing CSV file: " + params.fileName);
        var decodedBytes = Utilities.base64Decode(params.fileContent);
        var fileName = campaignId + '_' + (params.fileName || 'campaign.csv');
        var blob = Utilities.newBlob(decodedBytes, 'text/csv', fileName);
        var folder = DriveApp.getFolderById(CONFIG.FOLDER_ID.CAMPAIGNS);
        var file = folder.createFile(blob);
        fileUrl = file.getUrl();
        Logger.log("[createNewCampaign] File stored at: " + fileUrl);
      } catch (storeErr) {
        Logger.log("[createNewCampaign] Failed to store file: " + storeErr.message);
        return { success: false, error: "Failed to store uploaded file: " + storeErr.message };
      }
    }

    // Setup complete settings structure
    const settingsData = {
      projectId: projectId,
      accounts: accountIds,
      channel: parsedStrategy.channel || "email",
      name: parsedStrategy.name || campaignId,
      subject: parsedStrategy.subject || "",
      body: parsedStrategy.body || "",
      replyFolder: parsedStrategy.replyFolder || "",
      fileUrl: fileUrl,
      smtpSettings: parsedStrategy.smtpSettings || [],
      deliveryMethod: parsedStrategy.deliveryMethod || "smtp",
      platform: parsedStrategy.platform || "",
      // Owner for engine-side user quota checks (execute-campaign reads settings.userId)
      userId: params.userId || "",
      // Engagement (write actions) vs read-only tasks ΓÇö derived client-side
      // from socialInteractionTypes.
      engagementMode: parsedStrategy.engagementMode === true,
      
      // Staged prep parameters
      validationStaged: parsedStrategy.validationStaged || false,
      validationStatus: parsedStrategy.validationStatus || "idle",
      enrichmentStaged: parsedStrategy.enrichmentStaged || false,
      enrichmentStatus: parsedStrategy.enrichmentStatus || "idle",
      aiPersonalizationStaged: parsedStrategy.aiPersonalizationStaged || false,
      aiPersonalizationPrompt: parsedStrategy.aiPersonalizationPrompt || "",
      personalizationStatus: parsedStrategy.personalizationStatus || "idle",
      executeStaged: parsedStrategy.executeStaged ?? true,
      
      // Link tracking parameters
      linkType: parsedStrategy.linkType || "project",
      linkId: parsedStrategy.linkId || "",
      
      // Social targeting options
      socialInteractionTypes: parsedStrategy.socialInteractionTypes || [],
      socialStrategyPrompt: parsedStrategy.socialStrategyPrompt || "",
      socialKeywords: parsedStrategy.socialKeywords || [],
      
      // Campaign mode + interactions-only (AI inbox watcher) support
      campaignMode: parsedStrategy.campaignMode || (fileUrl ? "file" : "interactions-only"),
      targetLink: parsedStrategy.targetLink || "",
      personalizeLink: parsedStrategy.personalizeLink === true,
      linkParam: parsedStrategy.linkParam || "email",
      helperKeyword: parsedStrategy.helperKeyword || "",
      interactionTargetLink: parsedStrategy.interactionTargetLink || "",
      linkAfterTurns: (parsedStrategy.linkAfterTurns !== undefined && parsedStrategy.linkAfterTurns !== null) ? Number(parsedStrategy.linkAfterTurns) : 2,
      emailKeywords: parsedStrategy.emailKeywords || [],
      emailStrategyPrompt: parsedStrategy.emailStrategyPrompt || "",
      interactionAccounts: parsedStrategy.interactionAccounts || [],
      interactionStaged: parsedStrategy.interactionStaged || false,
      interactionStatus: parsedStrategy.interactionStatus || "idle",
      interactionStopAfterHours: parsedStrategy.interactionStopAfterHours || 72,
      interactionMaxReplies: parsedStrategy.interactionMaxReplies || 100,
      
      // DM to all CSV profiles flag
      shouldSendMessage: parsedStrategy.shouldSendMessage || false,

      // Comment policy toggles MUST live in `settings` (the engine and the UI
      // both read that column — the `context` column is not authoritative).
      // Persist them at creation so later partial edits cannot silently drop
      // a choice the user made when the campaign was created. allowComments
      // defaults ON for backward compatibility with every existing campaign.
      allowComments: parsedStrategy.allowComments === undefined || parsedStrategy.allowComments === null || String(parsedStrategy.allowComments).trim() === ''
        ? true
        : (parsedStrategy.allowComments === true || String(parsedStrategy.allowComments).toLowerCase() === 'true'),
      requireAiForComments: parsedStrategy.requireAiForComments === true || String(parsedStrategy.requireAiForComments || '').toLowerCase() === 'true',
      targetedComments: parsedStrategy.targetedComments === true || String(parsedStrategy.targetedComments || '').toLowerCase() === 'true',

      // Campaign duration (days) ΓÇö bounded during creation by SETTINGS.campaignMaxDurationDays
      durationDays: (function() {
        var maxSetting = parseInt(getSettingValue("campaignMaxDurationDays"), 10);
        var maxDays = (!isNaN(maxSetting) && maxSetting > 0) ? maxSetting : 365;
        var requested = parseInt(parsedStrategy.durationDays, 10);
        if (isNaN(requested) || requested <= 0) requested = maxDays; // default to the admin ceiling (no hardcoded duration)
        return Math.max(1, Math.min(requested, maxDays));
      })()
    };

    var allConnectedAccounts = (accountIds || []).concat(settingsData.interactionAccounts || []);
    var initialStats = buildCampaignStatsAccounts(allConnectedAccounts, settingsData.platform || settingsData.channel || "", null);

    const campaignData = {
      createdOn: new Date().toISOString(),
      campaignId: campaignId,
      userId: params.userId || "anonymous",
      type: parsedStrategy.type || (parsedStrategy.channel === "social" ? "Social" : "general"),
      fileUrl: fileUrl,
      settings: JSON.stringify(settingsData),
      context: typeof strategyContext === "object" ? JSON.stringify(strategyContext) : (strategyContext || "{}"),
      status: initialStatus,
      stats: JSON.stringify(initialStats),
      updatedOn: new Date().toISOString()
    };

    // Ensure the campaigns sheet exists before writing
    ensureCampaignsSheet();

    // Always persist the campaign to sheet before any execution
    var saveResult = setRowDataByHeaderMap(CONFIG.SHEET_NAME.CAMPAIGNS, campaignData);
    if (!saveResult.success) {
      return { success: false, error: "Failed to save campaign: " + saveResult.error };
    }

    // If status is draft, just save and do not call the external serverless executor immediately
    if (initialStatus === "draft") {
      return {
        success: true,
        message: "Draft campaign saved successfully",
        campaignId: campaignId,
        fileUrl: fileUrl,
        details: campaignData
      };
    }

    // 1. Fetch full account details including cookies for each accountId
    const accountsWithCookies = [];
    for (const id of accountIds) {
      const result = getRowsByColumn("hub", "submissionId", id);
      if (result.success && result.count > 0) {
        const row = result.data[0];
        const headers = result.headers;
        const cookieJSON = row[headers.indexOf("cookieJSON")];

        if (cookieJSON) {
          accountsWithCookies.push({
            accountId: id,
            type: row[headers.indexOf("type")],
            identifier: row[headers.indexOf("email")],
            cookies: JSON.parse(cookieJSON)
          });
        }
      }
    }

    if (accountsWithCookies.length === 0) {
      return { success: false, error: "No accounts with valid cookies found for execution" };
    }

    // 2. Prepare payload for serverless engine
    const payload = {
      campaignId,
      projectId,
      accounts: accountsWithCookies,
      settings: settingsData,
      context: parsedStrategy,
      timestamp: new Date().toISOString()
    };

    // 3. Dispatch to owning servers (fan-out per account's session instance);
    //    fallback fleet only for accounts with no/inactive server.
    var dispatch = dispatchCampaignToServers("/api/execute-campaign", payload, accountIds, {
      platform: settingsData.platform,
      serverType: channelToServerType(settingsData.channel)
    });

    if (dispatch.attempted === 0 || dispatch.failed === dispatch.attempted) {
      // A failed dispatch must never write 'draft' - that hides the campaign from
      // the UI (which stops polling on draft) even if an engine trigger is alive.
      // 'paused' is resumable and keeps the correct state visible.
      var fallbackStatus = "paused";
      try {
        var existing = getRowsByColumn("campaigns", "campaignId", campaignId);
        if (existing && existing.success && existing.count > 0) {
          var eh = existing.headers || [];
          var esi = eh.indexOf("settings");
          var es = esi !== -1 ? existing.data[0][esi] : null;
          var eso = typeof es === "string" ? JSON.parse(es) : (es || {});
          var ea = (eso && eso.analytics) || {};
          var sentish2 = Number(ea.sent || 0) + Number(ea.delivered || 0) + Number(ea.failed || 0) + Number(ea.skipped || 0) + Number(ea.skippedAlreadySent || 0);
          var progressed = Number(eso && eso.lastProcessedRow || 0) > 0 || sentish2 > 0 || !!(eso && eso.mailMerged);
          var cur = String(existing.data[0][eh.indexOf("status")] || "").trim().toLowerCase();
          if (progressed || ["paused", "resting", "limit reached", "processing", "staged", "running"].indexOf(cur) !== -1) fallbackStatus = "paused";
        }
      } catch (e) {}
      auditCampaignStatus(campaignId, fallbackStatus, "gas-execute-dispatch-failed");
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
        status: fallbackStatus,
        updatedOn: new Date().toISOString()
      });
      var reason = (dispatch && dispatch.reasons && dispatch.reasons.length) ? (" " + dispatch.reasons.join(" | ")) : "";
      return { success: false, error: "All engine dispatches failed for execution." + reason };
    }

    return {
      success: true,
      message: "Campaign execution dispatched to " + dispatch.attempted + " engine instance(s)",
      executionId: null,
      details: { dispatched: dispatch.attempted, failed: dispatch.failed },
      campaignId: campaignId
    };

  } catch (error) {
    Logger.log("Error in createNewCampaign: " + error.message);
    return {
      success: false,
      error: error.message,
      stack: error.stack
    };
  }
}

/**
 * Ensure the campaigns sheet exists with proper headers, create if missing
 */
function ensureCampaignsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(CONFIG.SHEET_NAME.CAMPAIGNS);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.SHEET_NAME.CAMPAIGNS);
    const headers = ["sn", "createdOn", "campaignId", "userId", "type", "fileUrl", "settings", "context", "status", "stats", "updatedOn"];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    Logger.log("Created campaigns sheet with headers");
  } else {
    // Heal #REF! header if present (column A has a formula, but header got broken)
    var firstHeader = sheet.getRange(1, 1).getValue();
    if (firstHeader === "#REF!") {
      sheet.getRange(1, 1).setValue("sn");
      Logger.log("Healed #REF! header back to 'sn'");
    }
  }
}

/**
 * Execute an existing draft campaign
 * @param {Object} params - Campaign execution parameters
 * @returns {Object} Execution status
 */
function executeCampaign(params) {
  try {
    const gateShooting = requireSetting("allowShooting", "campaign shooting");
    if (gateShooting) return gateShooting;
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    // 1. Fetch campaign row
    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const row = result.data[0];
    const headers = result.headers;
    if (checkAndCompleteExpiredCampaign(campaignId, row, headers)) {
      return { success: false, error: "Campaign duration has elapsed and the campaign is completed.", status: "completed", completed: true };
    }
    const currentStatus = row[headers.indexOf("status")];
    if (currentStatus && String(currentStatus).trim().toLowerCase() === "paused") {
      return { success: false, error: "Campaign is paused. Resume it to continue shooting." };
    }
    if (currentStatus && String(currentStatus).trim().toLowerCase() === "completed") {
      return { success: false, error: "Campaign is already completed.", status: "completed", completed: true };
    }

    const settingsStr = row[headers.indexOf("settings")];
    const contextStr = row[headers.indexOf("context")];

    let settings = {};
    try {
      settings = typeof settingsStr === "string" ? JSON.parse(settingsStr) : (settingsStr || {});
    } catch (e) {
      Logger.log("Error parsing settings: " + e.message);
    }

    const projectId = settings.projectId || "";
    const accountIds = settings.accounts || [];

    // 2. Fetch full account details including cookies for each accountId
    const accountsWithCookies = [];
    for (const id of accountIds) {
      const res = getRowsByColumn("hub", "submissionId", id);
      if (res.success && res.count > 0) {
        const r = res.data[0];
        const h = res.headers;
        const cookieJSON = r[h.indexOf("cookieJSON")];

        if (cookieJSON) {
          accountsWithCookies.push({
            accountId: id,
            type: r[h.indexOf("type")],
            identifier: r[h.indexOf("email")],
            cookies: JSON.parse(cookieJSON)
          });
        }
      }
    }

    // 3. Prepare payload for serverless engine
    const payload = {
      campaignId,
      projectId,
      accounts: accountsWithCookies,
      settings: settings,
      context: contextStr ? (typeof contextStr === "string" ? JSON.parse(contextStr) : contextStr) : {},
      timestamp: new Date().toISOString()
    };

    // 4. Dispatch to owning servers (fan-out per account's session instance);
    //    fallback fleet only for accounts with no/inactive server.
    var dispatch = dispatchCampaignToServers("/api/execute-campaign", payload, accountIds, {
      platform: settings.platform,
      serverType: channelToServerType(settings.channel)
    });

    if (dispatch.attempted > 0 && dispatch.failed < dispatch.attempted) {
      // Update status to 'running'
      auditCampaignStatus(campaignId, "running", "gas-executeCampaign");
      const updates = {
        status: "running",
        updatedOn: new Date().toISOString()
      };
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);

      return {
        success: true,
        message: "Campaign dispatched to " + dispatch.attempted + " engine instance(s)",
        data: { dispatched: dispatch.attempted, failed: dispatch.failed }
      };
    } else {
      return {
        success: false,
        error: "Failed to execute campaign via serverless API (all dispatches failed)." + ((dispatch && dispatch.reasons && dispatch.reasons.length) ? (" " + dispatch.reasons.join(" | ")) : "")
      };
    }

  } catch (error) {
    Logger.log("Error in executeCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Owner of a campaigns-sheet row: the userId column first, then the
 * settings blob's userId (older rows), else ''.
 * @param {Array} row - campaigns-sheet row values
 * @param {Array} headers - campaigns-sheet headers
 * @returns {string}
 */
function getCampaignRowUserId(row, headers) {
  try {
    var idx = headers.indexOf("userId");
    if (idx !== -1 && String(row[idx] || "").trim()) {
      return String(row[idx]).trim();
    }
    var sIdx = headers.indexOf("settings");
    if (sIdx !== -1) {
      var raw = row[sIdx];
      var s = typeof raw === "string" ? JSON.parse(raw) : (raw || {});
      if (s && s.userId) return String(s.userId).trim();
    }
  } catch (e) {
    Logger.log("[getCampaignRowUserId] " + e.message);
  }
  return "";
}

/**
 * Per-user concurrent campaign pre-check (mirrors engine
 * checkUserConcurrentCampaigns in utils/campaignConcurrency.js). Reads
 * the user's PLAN (Limits sheet campaignConcurrentLimit; fallback 1 ΓÇö safety
 * valve), never the SETTINGS sheet, and counts
 * this user's campaigns-sheet rows whose status is active
 * (running/processing/staged/resting), excluding excludeCampaignId.
 * 'resting' counts because a cooldown campaign wakes automatically via
 * TRIGGERS and therefore still holds its slot. Fail-open on sheet errors
 * (historical behavior) but logs.
 * @param {string} userId
 * @param {string} [excludeCampaignId]
 * @returns {{allowed: boolean, current: number, limit: number}}
 */
/**
 * Read a numeric column from the user's PLAN row in the Limits sheet.
 * Returns 0 when unavailable (caller applies its own fallback).
 */
function getPlanColumnForUser(userId, columnName) {
  try {
    var uid = String(userId || "").trim();
    if (!uid) return 0;
    var userResult = getRowsByColumn("user", "userId", uid);
    if (!userResult.success || !userResult.count) return 0;
    var planIdx = userResult.headers.indexOf("plan");
    var userPlan = planIdx !== -1 ? String(userResult.data[0][planIdx] || "").trim() : "";
    if (!userPlan) return 0;
    var limitsResult = getRowsByColumn("limits", "plan", userPlan);
    if (!limitsResult.success || !limitsResult.count) return 0;
    var colIdx = limitsResult.headers.indexOf(columnName);
    if (colIdx === -1) return 0;
    var val = parseInt(limitsResult.data[0][colIdx], 10);
    return isFinite(val) && val > 0 ? val : 0;
  } catch (e) {
    Logger.log("[getPlanColumnForUser] " + columnName + " failed: " + e.message);
    return 0;
  }
}

function checkConcurrentCampaignsForUser(userId, excludeCampaignId) {
  try {
    // Per-user concurrent cap comes from the USER'S PLAN, never the SETTINGS sheet.
    var planLimit = getPlanColumnForUser(userId, "campaignConcurrentLimit");
    var limit = planLimit > 0 ? planLimit : 1;

    var uid = String(userId || "").trim();
    if (!uid) return { allowed: true, current: 0, limit: limit };

    var result = getRowsByColumn("campaigns", "userId", uid);
    if (!result.success) return { allowed: true, current: 0, limit: limit };

    var headers = result.headers || [];
    var userIdx = headers.indexOf("userId");
    var statusIdx = headers.indexOf("status");
    var campaignIdIdx = headers.indexOf("campaignId");
    if (userIdx === -1 || statusIdx === -1) return { allowed: true, current: 0, limit: limit };

    var excludeId = excludeCampaignId ? String(excludeCampaignId).trim() : null;
    var activeStatuses = ["running", "processing", "staged", "resting"];
    var current = 0;
    (result.data || []).forEach(function (row) {
      if (String(row[userIdx] || "").trim() !== uid) return;
      if (excludeId && campaignIdIdx !== -1 && String(row[campaignIdIdx] || "").trim() === excludeId) return;
      var status = String(row[statusIdx] || "").trim().toLowerCase();
      if (activeStatuses.indexOf(status) !== -1) current++;
    });

    return { allowed: current < limit, current: current, limit: limit };
  } catch (error) {
    Logger.log("[checkConcurrentCampaignsForUser] Check failed (fail-open): " + error.message);
    return { allowed: true, current: 0, limit: 1 };
  }
}

/**
 * Standard concurrent-limit rejection payload (same wording/shape as the
 * engine's 429 so the frontend can show one message everywhere).
 * @param {{current: number, limit: number}} conc
 * @returns {Object}
 */
function concurrentLimitError(conc) {
  return {
    success: false,
    concurrentLimit: true,
    current: conc.current,
    limit: conc.limit,
    error: "Concurrent campaign limit reached (" + conc.current + "/" + conc.limit + " running). Pause or complete a campaign to free a slot."
  };
}

/**
 * Start the full staged pipeline for an existing draft campaign via the
 * engine's pipeline-orchestrator (auto-chains Validate ΓåÆ Enrich ΓåÆ Personalize ΓåÆ Execute ΓåÆ Interact).
 * @param {Object} params - { campaignId }
 * @returns {Object} Orchestrator status
 */

/**
 * Resolve an effective platform for campaign routing when settings.platform is empty.
 * Derives from the campaign's selected account(s) (cookie/hub platform), so account-session
 * campaigns are matched against servers that actually support that account platform (e.g. OUTLOOK).
 */
function resolveCampaignRoutingPlatform(settings, accountIds) {
  var p = (settings && settings.platform) ? String(settings.platform).trim() : "";
  if (p) return p;
  try {
    var ids = Array.isArray(accountIds) ? accountIds : ((settings && settings.accounts) || []);
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (!id) continue;
      // accountId is hub submissionId -> get browserId -> cookie platform
      var res = getRowsByColumn("hub", "submissionId", id);
      if (res && res.success && res.count > 0) {
        var h = res.headers || [];
        var bIdx = h.indexOf("browserId");
        var browserId = bIdx !== -1 ? String(res.data[0][bIdx] || "").trim() : "";
        if (browserId && typeof getPlatformForBrowserId === "function") {
          var cp = String(getPlatformForBrowserId(browserId) || "").trim();
          if (cp) return cp;
        }
        // fallback: hub row may carry platform/type
        var pIdx = h.indexOf("platform");
        if (pIdx !== -1 && res.data[0][pIdx]) return String(res.data[0][pIdx]).trim();
        var tIdx = h.indexOf("type");
        if (tIdx !== -1 && res.data[0][tIdx]) return String(res.data[0][tIdx]).trim();
      }
    }
  } catch (e) {
    Logger.log("[resolveCampaignRoutingPlatform] non-fatal: " + e.message);
  }
  return "";
}

function runCampaignPipeline(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    // Fire-and-forget: trigger the engine pipeline without waiting for completion.
    // The pipeline (especially validation with browser verification) can take 5+ minutes.
    // Apps Script web apps have a 6-minute limit, so we must not block.
    var pipelinePlatform = '';
    var pipelineAccountIds = [];
    var pipelineUserId = '';
    var pipelineStatusBefore = '';
    try {
      var campaignResult = getRowsByColumn("campaigns", "campaignId", campaignId);
      if (campaignResult.success && campaignResult.count > 0) {
        if (checkAndCompleteExpiredCampaign(campaignId, campaignResult.data[0], campaignResult.headers)) {
          return { success: false, error: "Campaign duration has elapsed and the campaign is completed.", status: "completed", completed: true };
        }
        var curPipelineStatus = String(campaignResult.data[0][campaignResult.headers.indexOf("status")] || "").trim().toLowerCase();
        if (curPipelineStatus === "completed") {
          return { success: false, error: "Campaign is already completed.", status: "completed", completed: true };
        }
        var pipelineSettingsRaw = campaignResult.data[0][campaignResult.headers.indexOf("settings")];
        var pipelineSettings = typeof pipelineSettingsRaw === "string" ? JSON.parse(pipelineSettingsRaw) : (pipelineSettingsRaw || {});
        pipelinePlatform = resolveCampaignRoutingPlatform(pipelineSettings, pipelineSettings.accounts || []) || '';
        pipelineAccountIds = pipelineSettings.accounts || [];
        pipelineUserId = getCampaignRowUserId(campaignResult.data[0], campaignResult.headers);
        var pipeStatusIdx = campaignResult.headers.indexOf("status");
        pipelineStatusBefore = pipeStatusIdx !== -1 ? String(campaignResult.data[0][pipeStatusIdx] || "").trim() : '';
      }
    } catch (platformError) {
      Logger.log("[runCampaignPipeline] Could not resolve campaign platform: " + platformError.message);
    }

    // Per-user concurrent campaign guard (SETTINGS campaignConcurrentLimit).
    // Pre-check BEFORE marking running/dispatching so the user actually sees
    // this rejection ΓÇö the orchestrator's own 429 is fire-and-forget.
    if (pipelineUserId) {
      var conc = checkConcurrentCampaignsForUser(pipelineUserId, campaignId);
      if (!conc.allowed) {
        Logger.log("[runCampaignPipeline] Blocked: user at " + conc.current + "/" + conc.limit + " concurrent campaigns.");
        return concurrentLimitError(conc);
      }
    }

    // Mark 'running' BEFORE dispatch so two rapid clicks (or two tabs) cannot
    // both pass the pre-check, and so the orchestrator's exclude-self count
    // matches reality. Also makes a dispatch failure revertable below.
    auditCampaignStatus(campaignId, "running", "gas-runCampaignPipeline");
    setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
      status: "running",
      updatedOn: new Date().toISOString(),
    });

    // Fan-out: one orchestrator trigger per owning server (scoped accountIds),
    // fallback fleet only for accounts with no/inactive server.
    try {
      var pipelineChannel = '';
      try {
        var _pr = getRowsByColumn("campaigns", "campaignId", campaignId);
        if (_pr && _pr.success && _pr.count > 0) {
          var _ph = _pr.headers || [];
          var _si = _ph.indexOf("settings");
          var _ps = _si !== -1 ? _pr.data[0][_si] : null;
          var _pso = typeof _ps === "string" ? JSON.parse(_ps) : (_ps || {});
          pipelineChannel = String((_pso && _pso.channel) || '').trim();
        }
      } catch (e) {}
      var dispatch = dispatchCampaignToServers("/api/pipeline-orchestrator", { campaignId }, pipelineAccountIds, {
        platform: pipelinePlatform,
        serverType: channelToServerType(pipelineChannel)
      });
      if (!dispatch || dispatch.attempted === 0 || dispatch.failed >= dispatch.attempted) {
        var reason = (dispatch && dispatch.reasons && dispatch.reasons.length) ? (" " + dispatch.reasons.join(" | ")) : "";
        // Dump links sheet for diagnostics
        var linksDump = "";
        try {
          var lr = getAllRows(CONFIG.SHEET_NAME.LINKS);
          if (lr && lr.success && lr.data) {
            var h = lr.headers;
            var urlI = h.indexOf('severlessURL');
            var statusI = h.indexOf('severlessStatus');
            var catI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesscategory'; });
            var typeI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesstype'; });
            var platI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlessplatform'; });
            lr.data.forEach(function(row) {
              linksDump += " [" + (urlI!==-1?row[urlI]:'') + "|" + (statusI!==-1?row[statusI]:'') + "|" + (catI!==-1?row[catI]:'') + "|" + (typeI!==-1?row[typeI]:'') + "|" + (platI!==-1?row[platI]:'') + "]";
            });
          }
        } catch (e) {}
        var diag = " [diag: platform=" + pipelinePlatform + " accounts=" + pipelineAccountIds.length + " attempted=" + (dispatch ? dispatch.attempted : 0) + " failed=" + (dispatch ? dispatch.failed : 0) + " targets=" + (dispatch && dispatch.targets ? dispatch.targets.join(",") : "") + " links=" + linksDump + "]";
        throw new Error("Engine server is offline or unreachable. Start the engine and try again." + reason + diag);
      }
    } catch (dispatchError) {
      // If a live engine is ALREADY actively running this campaign (e.g. the
      // visible local engine received the trigger), a dispatch "failure" here is
      // a false negative from Apps Script UrlFetch. Do NOT revert to paused in
      // that case — leave it running so the live engine continues. Retry-ping
      // inside isEngineRunningCampaign avoids transient fetch drops.
      try {
        var _chk = getRowsByColumn("campaigns", "campaignId", campaignId);
        if (_chk && _chk.success && _chk.count > 0) {
          var _ch = _chk.headers || [];
          var _csi = _ch.indexOf("settings");
          var _cs = _csi !== -1 ? _chk.data[0][_csi] : null;
          var _cso = typeof _cs === "string" ? JSON.parse(_cs) : (_cs || {});
          var _cids = Array.isArray(_cso.accounts) ? _cso.accounts : [];
          var _ui = _ch.indexOf("updatedOn");
          var _updatedOn = _ui !== -1 ? _chk.data[0][_ui] : null;
          if (isEngineRunningCampaign(campaignId, _cso, _cids, _updatedOn)) {
            Logger.log("[runCampaignPipeline] dispatch reported failure but a live engine is actively running " + campaignId + " — skipping revert to paused.");
            return { success: true, message: "Pipeline already running on a live engine", campaignId: campaignId, skippedRevert: true };
          }
        }
      } catch (liveCheckErr) {
        Logger.log("[runCampaignPipeline] live-engine check failed (continuing to fail-safe revert): " + liveCheckErr.message);
      }
      // Revert so a failed dispatch never leaves a zombie 'running' row with nothing dispatched.
      // Always 'paused' (resumable, UI-visible). 'draft' is only for a never-started campaign.
      var revertStatus = "paused";
      try {
        var before = String(pipelineStatusBefore || "").trim().toLowerCase();
        var hasProgress = false;
        var rr = getRowsByColumn("campaigns", "campaignId", campaignId);
        if (rr && rr.success && rr.count > 0) {
          var hh = rr.headers || [];
          var si = hh.indexOf("settings");
          var rawS = si !== -1 ? rr.data[0][si] : null;
          var sObj = typeof rawS === "string" ? JSON.parse(rawS) : (rawS || {});
          var analytics = (sObj && sObj.analytics) || {};
          var sentish = Number(analytics.sent || 0) + Number(analytics.delivered || 0) + Number(analytics.failed || 0) + Number(analytics.skipped || 0) + Number(analytics.skippedAlreadySent || 0);
          hasProgress = Number(sObj && sObj.lastProcessedRow || 0) > 0 || sentish > 0 || !!(sObj && sObj.mailMerged) || (sObj && sObj._scopedCompleted && Object.keys(sObj._scopedCompleted || {}).length > 0);
        }
        if (["paused", "resting", "limit reached", "processing", "staged", "running"].indexOf(before) !== -1 || hasProgress) {
          revertStatus = "paused";
        } else if (before === "completed" || before === "failed" || before === "error") {
          revertStatus = pipelineStatusBefore;
        } else if (before && before !== "draft") {
          revertStatus = pipelineStatusBefore;
        }
        // before === 'draft' keeps the safe default 'paused' - a dispatch was
        // attempted, so the campaign is no longer a pristine draft.
      } catch (e) {
        Logger.log("[runCampaignPipeline] revert status detection failed (defaulting safely): " + e.message);
        var beforeRaw = String(pipelineStatusBefore || "").trim().toLowerCase();
        revertStatus = ["completed", "failed", "error"].indexOf(beforeRaw) !== -1 ? pipelineStatusBefore : "paused";
      }
      try {
        auditCampaignStatus(campaignId, revertStatus, "gas-pipeline-dispatch-revert");
        setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
          status: revertStatus,
          updatedOn: new Date().toISOString(),
        });
      } catch (revertError) {
        Logger.log("[runCampaignPipeline] Failed to revert status after dispatch error: " + revertError.message);
      }
      throw dispatchError;
    }

    return {
      success: true,
      message: "Pipeline started",
      campaignId: campaignId,
    };
  } catch (error) {
    Logger.log("Error in runCampaignPipeline: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Update an existing campaign's settings or status
 * @param {Object} params - Campaign parameters
 */
function updateCampaign(params) {
  try {
    const { campaignId, settings, status } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    const updates = {
      updatedOn: new Date().toISOString()
    };
    if (settings) {
      // Merge the incoming strategy context INTO the existing settings cell so
      // fields the context does not carry (accounts, platform, projectId,
      // engagementMode, userId, ΓÇª) survive edits instead of being wiped.
      var mergedSettingsStr = settings;
      try {
        var incoming = typeof settings === "string" ? JSON.parse(settings) : settings;
        if (incoming && typeof incoming === "object" && !Array.isArray(incoming)) {
          var existingSettings = {};
          var existingResult = getRowsByColumn("campaigns", "campaignId", campaignId);
          if (existingResult.success && existingResult.count > 0) {
            var exHeaders = existingResult.headers;
            var exSettingsRaw = existingResult.data[0][exHeaders.indexOf("settings")];
            try {
              existingSettings = typeof exSettingsRaw === "string" ? JSON.parse(exSettingsRaw) : (exSettingsRaw || {});
            } catch (exErr) {
              existingSettings = {};
            }
            if (typeof existingSettings !== "object" || existingSettings === null || Array.isArray(existingSettings)) {
              existingSettings = {};
            }
          }
          var mergedSettings = {};
          var mergeKey;
          for (mergeKey in existingSettings) {
            if (Object.prototype.hasOwnProperty.call(existingSettings, mergeKey)) mergedSettings[mergeKey] = existingSettings[mergeKey];
          }
          for (mergeKey in incoming) {
            if (!Object.prototype.hasOwnProperty.call(incoming, mergeKey)) continue;
            if (incoming[mergeKey] === undefined) continue;
            mergedSettings[mergeKey] = incoming[mergeKey];
          }
          // MIGRATION: older rows stored the comment-policy toggles only in the
          // context column. Copy them into settings on the next save so the
          // engine (which reads settings) keeps honoring the original choice.
          for (var policyKey of ["allowComments", "requireAiForComments", "targetedComments"]) {
            if (mergedSettings[policyKey] !== undefined) continue;
            try {
              var ctxIdx = exHeaders.indexOf("context");
              var ctxRawValue = ctxIdx >= 0 ? existingResult.data[0][ctxIdx] : null;
              var legacyContext = typeof ctxRawValue === "string" ? JSON.parse(ctxRawValue) : (ctxRawValue || {});
              if (legacyContext && legacyContext[policyKey] !== undefined) {
                mergedSettings[policyKey] = legacyContext[policyKey];
              } else if (policyKey === "allowComments") {
                // Existing campaigns always allowed comments before this switch
                // existed — preserve their behavior unless the user opts out.
                mergedSettings.allowComments = true;
              }
            } catch (ctxErr) {
              Logger.log("updateCampaign context policy migration notice: " + ctxErr.message);
            }
          }
          if (incoming && incoming.durationDays !== undefined) {
            var maxDurSetting = parseInt(getSettingValue("campaignMaxDurationDays"), 10);
            var maxDurDays = (!isNaN(maxDurSetting) && maxDurSetting > 0) ? maxDurSetting : 365;
            var reqDurDays = parseInt(incoming.durationDays, 10);
            var existingDurDays = parseInt(existingSettings.durationDays, 10);
            var durUnchanged = !isNaN(existingDurDays) && reqDurDays === existingDurDays;
            if (!isNaN(reqDurDays) && reqDurDays > 0) {
              // Only constrain a NEW duration the user actually set. An edit that
              // leaves duration untouched must not silently re-clamp a previously
              // saved value just because the global ceiling was lowered since.
              mergedSettings.durationDays = durUnchanged ? existingDurDays : Math.min(reqDurDays, maxDurDays);
            }
          }
          if (mergedSettings.accounts && Array.isArray(mergedSettings.accounts)) {
            var maxAccountsSetting = getSettingValue("maxAccountsPerCampaign");
            var maxAllowedAccounts = maxAccountsSetting ? parseInt(maxAccountsSetting, 10) : 1;
    if (isNaN(maxAllowedAccounts) || maxAllowedAccounts <= 0) maxAllowedAccounts = 1;
            if (mergedSettings.accounts.length > maxAllowedAccounts) {
              return {
                success: false,
                error: "Cannot add more than " + maxAllowedAccounts + " accounts to a campaign. You selected " + mergedSettings.accounts.length + "."
              };
            }
          }
          mergedSettingsStr = JSON.stringify(mergedSettings);
          try {
            var existingStatsObj = null;
            if (existingResult && existingResult.success && existingResult.count > 0) {
              var stIdx = existingResult.headers.indexOf("stats");
              if (stIdx !== -1 && existingResult.data[0][stIdx]) {
                existingStatsObj = typeof existingResult.data[0][stIdx] === "string"
                  ? JSON.parse(existingResult.data[0][stIdx])
                  : existingResult.data[0][stIdx];
              }
            }
            var mergedAccIds = (mergedSettings.accounts || []).concat(mergedSettings.interactionAccounts || []);
            var updatedStatsObj = buildCampaignStatsAccounts(mergedAccIds, mergedSettings.platform || mergedSettings.channel || "", existingStatsObj);
            updates.stats = JSON.stringify(updatedStatsObj);
          } catch (stErr) {
            Logger.log("updateCampaign stats merge notice: " + stErr.message);
          }
        }
      } catch (mergeErr) {
        Logger.log("updateCampaign settings merge failed, replacing wholesale: " + mergeErr.message);
      }
      updates.settings = mergedSettingsStr;
      // Keep the dedicated `type` column truthful ΓÇö the UI reads it for the
      // Niche Category chip (frontend also falls back to settings.type).
      if (typeof incoming !== "undefined" && incoming && typeof incoming === "object" && incoming.type) {
        updates.type = String(incoming.type);
      }
    }
    if (status) updates.status = status;

    const result = setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);
    return { success: true, message: "Campaign updated successfully", data: result };
  } catch (error) {
    Logger.log("Error in updateCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Delete a campaign from the sheet
 * @param {Object} params - Campaign parameters
 */
function deleteCampaign(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    const result = deleteSheetRow("campaigns", "campaignId", campaignId);
    return { success: true, message: "Campaign deleted successfully", data: result };
  } catch (error) {
    Logger.log("Error in deleteCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Pause a running campaign. Only campaigns with status 'running' or 'Limit Reached'
 * can be paused. Paused campaigns will not shoot further contacts until resumed.
 * @param {Object} params - { campaignId }
 * @returns {Object} Result object
 */
function pauseCampaign(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const headers = result.headers;
    const row = result.data[0];
    const currentStatus = row[headers.indexOf("status")];
    const normalized = currentStatus ? String(currentStatus).trim().toLowerCase() : "";

    if (normalized === "paused") {
      return { success: true, message: "Campaign is already paused." };
    }
    // A user pause must be accepted from ANY active/intermediate state. The old
    // guard only allowed "running"/"limit reached", so clicking Pause while the
    // engine was "processing"/"staged"/"resting" was rejected — the UI showed
    // "Pause not yet confirmed" and the run kept going. Only terminal states
    // cannot be paused ("paused" itself is handled above).
    var nonPausable = ["completed", "error", "failed"];
    if (nonPausable.indexOf(normalized) !== -1) {
      return { success: false, error: "Cannot pause a " + (currentStatus || "unknown") + " campaign." };
    }

    const updates = {
      status: "paused",
      updatedOn: new Date().toISOString()
    };
    const settingsIdx = headers.indexOf("settings");
    if (settingsIdx !== -1 && row[settingsIdx]) {
      try {
        const settingsObj = typeof row[settingsIdx] === "string" ? JSON.parse(row[settingsIdx]) : (row[settingsIdx] || {});
        if (settingsObj && typeof settingsObj === "object") {
          let settingsChanged = false;
          ["validationStatus", "enrichmentStatus", "personalizationStatus", "interactionStatus"].forEach(function (k) {
            if (settingsObj[k] === "processing") {
              settingsObj[k] = "idle";
              settingsChanged = true;
            }
          });
          // Always persist the status audit entry, even if no stage status changed.
          auditCampaignStatus(campaignId, "paused", "gas-pauseCampaign", settingsObj);
          updates.settings = JSON.stringify(settingsObj);
        }
      } catch (e) {}
    }
    const writeResult = setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);
    if (!writeResult.success) {
      return { success: false, error: writeResult.error };
    }

    Logger.log(`[pauseCampaign] Campaign ${campaignId} paused (was: ${currentStatus})`);
    return { success: true, message: "Campaign paused successfully. No further contacts will be shot until resumed.", status: "paused" };
  } catch (error) {
    Logger.log("Error in pauseCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Resume a paused campaign and immediately continue shooting from the checkpoint.
 * @param {Object} params - { campaignId }
 * @returns {Object} Result object
 */
function resumeCampaign(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const headers = result.headers;
    const row = result.data[0];
    if (checkAndCompleteExpiredCampaign(campaignId, row, headers)) {
      return { success: false, error: "Campaign duration has elapsed and the campaign is completed.", status: "completed", completed: true };
    }
    const currentStatus = row[headers.indexOf("status")];
    const normalized = currentStatus ? String(currentStatus).trim().toLowerCase() : "";

    if (normalized === "completed") {
      return { success: false, error: "Campaign is already completed and cannot be resumed.", status: "completed", completed: true };
    }
    if (normalized !== "paused" && normalized !== "resting" && normalized !== "limit reached") {
      return { success: false, error: "Only paused or resting campaigns can be resumed (current status: " + (currentStatus || "unknown") + ")." };
    }

    // Per-user concurrent campaign guard (SETTINGS campaignConcurrentLimit).
    // Resume bypasses the pipeline pre-check entirely, so enforce the same
    // limit here before flipping to 'running'. Exclude self ΓÇö this campaign
    // may itself be 'resting'/'paused' and we are continuing it, not
    // starting a new one.
    var resumeUserId = getCampaignRowUserId(row, headers);
    if (resumeUserId) {
      var resumeConc = checkConcurrentCampaignsForUser(resumeUserId, campaignId);
      if (!resumeConc.allowed) {
        Logger.log("[resumeCampaign] Blocked: user at " + resumeConc.current + "/" + resumeConc.limit + " concurrent campaigns.");
        return concurrentLimitError(resumeConc);
      }
    }

    // Clear rest/lease markers on resume
    var resumeSettings = {};
    try {
      var settingsIdx = headers.indexOf("settings");
      if (settingsIdx !== -1) {
        var rawS = row[settingsIdx];
        resumeSettings = typeof rawS === "string" ? JSON.parse(rawS) : (rawS || {});
      }
    } catch (e) { resumeSettings = {}; }
    // Preserve the real rest cause (e.g. hourly_rate_limit) across resume
    // dispatch failures so the UI never loses why the campaign was resting.
    var prevRestReason = String(params.prevRestReason || resumeSettings.restReason || "");
    var prevRestDetail = String(params.prevRestDetail || resumeSettings.restDetail || "");
    var prevRestSetAt = String(params.prevRestSetAt || resumeSettings.restSetAt || "");
    delete resumeSettings.restUntil;
    delete resumeSettings.restReason;
    delete resumeSettings.restSetAt;
    delete resumeSettings.runLease;

    auditCampaignStatus(campaignId, "running", "gas-resumeCampaign", resumeSettings);
    const updates = {
      status: "running",
      settings: JSON.stringify(resumeSettings),
      updatedOn: new Date().toISOString()
    };
    const writeResult = setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);
    if (!writeResult.success) {
      return { success: false, error: writeResult.error };
    }

    Logger.log(`[resumeCampaign] Campaign ${campaignId} resumed from '${normalized}', continuing from checkpoint.`);

    // Continue from the correct pipeline stage (validate/enrich/personalize/execute/interact)
    // so paused/failed/retrying campaigns resume where they stopped, not by forcing execute.
    try {
      var pipelineAccountIds = Array.isArray(resumeSettings.accounts) ? resumeSettings.accounts : [];
      var pipelinePlatform = resolveCampaignRoutingPlatform(resumeSettings, pipelineAccountIds) || "";
      var dispatch = dispatchCampaignToServers("/api/pipeline-orchestrator", { campaignId }, pipelineAccountIds, {
        platform: pipelinePlatform,
        serverType: channelToServerType(resumeSettings.channel)
      });
      if (!dispatch || dispatch.attempted === 0 || dispatch.failed >= dispatch.attempted) {
        var reason = (dispatch && dispatch.reasons && dispatch.reasons.length) ? (" " + dispatch.reasons.join(" | ")) : "";
        // Dump links sheet for diagnostics
        var linksDump = "";
        try {
          var lr = getAllRows(CONFIG.SHEET_NAME.LINKS);
          if (lr && lr.success && lr.data) {
            var h = lr.headers;
            var urlI = h.indexOf('severlessURL');
            var statusI = h.indexOf('severlessStatus');
            var catI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesscategory'; });
            var typeI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlesstype'; });
            var platI = h.findIndex(function(x){ return String(x).trim().toLowerCase() === 'severlessplatform'; });
            lr.data.forEach(function(row) {
              linksDump += " [" + (urlI!==-1?row[urlI]:'') + "|" + (statusI!==-1?row[statusI]:'') + "|" + (catI!==-1?row[catI]:'') + "|" + (typeI!==-1?row[typeI]:'') + "|" + (platI!==-1?row[platI]:'') + "]";
            });
          }
        } catch (e) {}
        var diag = " [diag: platform=" + pipelinePlatform + " accounts=" + pipelineAccountIds.length + " attempted=" + (dispatch ? dispatch.attempted : 0) + " failed=" + (dispatch ? dispatch.failed : 0) + " targets=" + (dispatch && dispatch.targets ? dispatch.targets.join(",") : "") + " links=" + linksDump + "]";
        throw new Error("Engine server is offline or unreachable. Start the engine and try again." + reason + diag);
      }
      return { success: true, message: "Campaign resumed and continuing from checkpoint.", status: "running", dispatch: { attempted: dispatch.attempted, failed: dispatch.failed } };
    } catch (dispatchError) {
      // If a live engine is already actively running this campaign, treat the
      // dispatch failure as a false negative and leave it running (retry-ping
      // avoids transient Apps Script fetch drops). No revert / no error.
      try {
        var _rIds = Array.isArray(resumeSettings.accounts) ? resumeSettings.accounts : [];
        var _rUi = headers.indexOf("updatedOn");
        var _rUpdated = _rUi !== -1 ? row[_rUi] : null;
        if (isEngineRunningCampaign(campaignId, resumeSettings, _rIds, _rUpdated)) {
          Logger.log("[resumeCampaign] dispatch reported failure but a live engine is actively running " + campaignId + " — treating resume as successful.");
          return { success: true, message: "Campaign already running on a live engine", status: "running", skippedRevert: true };
        }
      } catch (liveCheckErr2) {
        Logger.log("[resumeCampaign] live-engine check failed (continuing to fail-safe): " + liveCheckErr2.message);
      }
      // Keep the real reason for the stop (e.g. a quota rest) intact. A failed
      // resume is a transport problem, not the cause the campaign was resting,
      // so do NOT wipe restUntil/restReason/restSetAt — the UI needs them.
      try {
        var rawDispatchMsg = dispatchError && dispatchError.message ? String(dispatchError.message) : "";
        var shortDispatchMsg = "";
        if (/no eligible engine server/i.test(rawDispatchMsg)) {
          shortDispatchMsg = "Resume failed: no eligible engine server for this campaign category/platform. Start the engine and retry.";
        } else if (rawDispatchMsg) {
          shortDispatchMsg = "Resume failed: " + rawDispatchMsg.split("\n")[0].slice(0, 180);
        } else {
          shortDispatchMsg = "Resume failed: engine server is offline or unreachable. Start the engine and retry.";
        }
        resumeSettings.lastEngineError = shortDispatchMsg;
        resumeSettings.lastResumeError = shortDispatchMsg;
        resumeSettings.lastResumeErrorAt = new Date().toISOString();
        // Preserve the pre-existing stop reason; only set a fallback when none exists.
        if (!resumeSettings.restReason) resumeSettings.restReason = prevRestReason || "resume_dispatch_failed";
        if (!resumeSettings.restDetail && prevRestDetail) resumeSettings.restDetail = prevRestDetail;
        // A failed resume dispatch (no eligible engine) is a transient engine
        // condition — rest with a cooldown so the trigger retries automatically.
        var resumeRestMin = parseInt(getSettingValue("campaignRestErrorMinutes"), 10);
        if (!(resumeRestMin > 0)) resumeRestMin = 15;
        resumeSettings.restUntil = Date.now() + resumeRestMin * 60 * 1000;
        resumeSettings.restSetAt = prevRestSetAt || new Date().toISOString();
        auditCampaignStatus(campaignId, "resting", "gas-resume-dispatch-failed", resumeSettings);
        setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
          status: "resting",
          settings: JSON.stringify(resumeSettings),
          updatedOn: new Date().toISOString()
        });
      } catch (revertErr) {
        Logger.log("[resumeCampaign] Failed to persist dispatch-failure rest for " + campaignId + ": " + (revertErr && revertErr.message));
      }
      return {
        success: false,
        error: resumeSettings.lastEngineError || "Resume failed: engine server is offline or unreachable.",
        status: "resting"
      };
    }
  } catch (error) {
    Logger.log("Error in resumeCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Bridge liveness check: when a campaign row is 'running'/'processing', verify
 * the owning engine server(s) are still reachable and actively executing it.
 * If the engine was killed/stopped (or restarted and dropped the in-memory run),
 * auto-pause the campaign in the sheet so the frontend never stays stuck on
 * 'running' forever.
 */
/**
 * Is ANY owning/resolved engine currently ALIVE and actively running this
 * campaign? Used to avoid reverting a row to 'paused' when the GAS dispatch
 * "failed" but a live engine (e.g. the visible local one) actually received the
 * trigger and is executing. Uses retry pings so a transient Apps Script fetch
 * failure does not prematurely declare the engine down. Returns true only on a
 * definitive positive signal; false otherwise so the fail-safe still applies.
 */
function isEngineRunningCampaign(campaignId, settings, accountIds, updatedOn, recentMs) {
  try {
    // A row freshly flipped to 'running' plus a REACHABLE engine is a live run
    // even if the in-process stage lease is not registered yet (stage handoff
    // window). Use a short grace window to avoid reverting a healthy campaign.
    var graceMs = recentMs || 3 * 60 * 1000;
    var markedAt = updatedOn ? new Date(updatedOn).getTime() : 0;
    var isRecent = !isNaN(markedAt) && markedAt > 0 && (Date.now() - markedAt) <= graceMs;
    var ids = Array.isArray(accountIds) ? accountIds : [];
    var platform = resolveCampaignRoutingPlatform(settings || {}, ids) || "";
    var serverType = channelToServerType((settings && settings.channel) || "");
    var grouping = resolveServerGroupsForAccounts(ids);
    var servers = Object.keys((grouping && grouping.groups) || {});
    if ((grouping && grouping.fallbackIds && grouping.fallbackIds.length > 0) || servers.length === 0) {
      var fb = String(resolveEngineUrl("", platform, serverType) || "").replace(/\/+$/, "");
      if (fb && servers.indexOf(fb) === -1) servers.push(fb);
    }
    // Also ping the campaign's own wireAccount-derived server via any available.
    if (servers.length === 0) {
      var any = String(getAnyAvailableServer ? getAnyAvailableServer() : "").replace(/\/+$/, "");
      if (any) servers.push(any);
    }
    for (var i = 0; i < servers.length; i++) {
      var ping = pingEngineServerWithRetry(servers[i], campaignId, 3);
      if (!ping || !ping.reachable) continue;
      if (ping.isCampaignActive === true) return true;
      // Reachable engine + freshly started row = live run in the handoff window.
      if (isRecent) {
        Logger.log("[isEngineRunningCampaign] reachable engine + recent running mark for " + campaignId + " — treating as live.");
        return true;
      }
    }
  } catch (e) {
    Logger.log("[isEngineRunningCampaign] check failed: " + e.message);
  }
  return false;
}

function checkAndPauseDeadEngineCampaign(campaignId, campaign) {
  try {
    if (!campaign) return false;
    var curStatus = String(campaign.status || "").trim().toLowerCase();
    if (curStatus !== "running" && curStatus !== "processing" && curStatus !== "staged") return false;

    var settings = (campaign.settings && typeof campaign.settings === "object") ? campaign.settings : {};
    var accountIds = Array.isArray(settings.accounts) ? settings.accounts : [];
    var platform = resolveCampaignRoutingPlatform(settings, accountIds) || "";
    var serverType = channelToServerType(settings.channel);

    var updatedOnTime = campaign.updatedOn ? new Date(campaign.updatedOn).getTime() : 0;
    // Long-running browser stages (validate/enrich/personalize) heartbeat the row
    // every 45s. A 25s grace used to pause them mid-run when the orchestrator's
    // own short-lived registration ended after dispatching a stage.
    var engineGraceMs = 5 * 60 * 1000;
    var lease = settings.runLease || {};
    var leaseHeartbeat = Number(lease.heartbeatAt || lease.startedAt);
    var lastEngineSignal = (!isNaN(leaseHeartbeat) && leaseHeartbeat > 0) ? leaseHeartbeat : updatedOnTime;
    var ageMs = (lastEngineSignal > 0 && !isNaN(lastEngineSignal)) ? (Date.now() - lastEngineSignal) : 999999;

    var grouping = resolveServerGroupsForAccounts(accountIds);
    var targetServers = Object.keys(grouping.groups || {});
    if (grouping.fallbackIds.length > 0 || targetServers.length === 0) {
      var fallbackBase = resolveEngineUrl("", platform, serverType).replace(/\/+$/, "");
      if (fallbackBase && targetServers.indexOf(fallbackBase) === -1) {
        targetServers.push(fallbackBase);
      }
    }

    if (targetServers.length === 0) return false;

    var anyServerRunning = false;
    var downReasons = [];

    for (var i = 0; i < targetServers.length; i++) {
      var srv = targetServers[i];
      var ping = pingEngineServer(srv, campaignId);
      if (ping.reachable) {
        if (Array.isArray(ping.activeCampaignIds)) {
          if (ping.isCampaignActive) {
            anyServerRunning = true;
            break;
          } else if (ageMs < engineGraceMs) {
            // Newly started, transitioning between stages, or a long browser
            // stage that is still heartbeating on a live engine.
            anyServerRunning = true;
            break;
          } else {
            downReasons.push("Engine is online but campaign process is no longer active");
          }
        } else {
          // Legacy engine build without activeCampaignIds array ΓÇö server is reachable
          anyServerRunning = true;
          break;
        }
      } else if (ping.timeout && !ping.definiteDown && ageMs < 300000) {
        // Engine ping timed out (event loop busy with browser) and row updated <5m ago
        anyServerRunning = true;
        break;
      } else {
        downReasons.push(ping.reason || "Engine server stopped responding");
      }
    }

    if (!anyServerRunning) {
      var reasonMsg = downReasons.length > 0
        ? downReasons[0] + " ΓÇö campaign was automatically paused."
        : "Engine server stopped responding ΓÇö campaign was automatically paused.";

      ["validationStatus", "enrichmentStatus", "personalizationStatus", "interactionStatus"].forEach(function (k) {
        if (settings[k] === "processing") {
          settings[k] = "idle";
        }
      });
      settings.lastEngineError = reasonMsg;
      delete settings.runLease;
      // A dead engine is an ENGINE condition, not a user pause. Put the campaign
      // into a timed rest so the TRIGGERS.js rest auto-resume can wake it.
      var restMin = parseInt(getSettingValue("campaignRestErrorMinutes"), 10);
      if (!(restMin > 0)) restMin = 15;
      settings.restUntil = Date.now() + restMin * 60 * 1000;
      settings.restReason = "engine_dead";
      settings.lastResumeError = reasonMsg;
      settings.lastResumeErrorAt = new Date().toISOString();
      settings.restSetAt = new Date().toISOString();

      auditCampaignStatus(campaignId, "resting", "gas-watchdog-dead-engine", settings);
      var nowIso = new Date().toISOString();
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, {
        status: "resting",
        settings: JSON.stringify(settings),
        updatedOn: nowIso
      });

      campaign.status = "resting";
      campaign.settings = settings;
      campaign.updatedOn = nowIso;
      campaign.engineStopped = true;
      campaign.engineError = reasonMsg;
      Logger.log("[checkAndPauseDeadEngineCampaign] Auto-paused campaign " + campaignId + ": " + reasonMsg);
      return true;
    }
  } catch (e) {
    Logger.log("[checkAndPauseDeadEngineCampaign] Error: " + e.message);
  }
  return false;
}

function getCampaign(params) {
  try {
    var campaignId = params.campaignId;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    var result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    var headers = result.headers;
    var row = result.data[0];
    var expired = checkAndCompleteExpiredCampaign(campaignId, row, headers);
    var campaign = {};
    headers.forEach(function(h, i) { campaign[h] = row[i]; });
    if (expired) {
      campaign.status = "completed";
    }

    // Parse JSON fields
    if (campaign.settings) {
      try { campaign.settings = JSON.parse(campaign.settings); } catch (e) {}
    }
    if (campaign.stats) {
      try { campaign.stats = JSON.parse(campaign.stats); } catch (e) {}
    }
    if (campaign.updatedOn) {
      try { campaign.updatedOn = JSON.parse(campaign.updatedOn); } catch (e) {}
    }

    // Bridge check: if the sheet still says 'running'/'processing', verify the
    // engine server is actually alive and running this campaign; if the engine
    // stopped responding, auto-pause the campaign and inform the frontend.
    if (!expired) {
      checkAndPauseDeadEngineCampaign(campaignId, campaign);
    }

    return { success: true, data: campaign };
  } catch (error) {
    Logger.log("Error in getCampaign: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Validate a campaign's email list
 * @param {Object} params - Campaign parameters
 */
function validateCampaignEmails(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    // 1. Fetch campaign row
    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const row = result.data[0];
    const headers = result.headers;
    const settingsStr = row[headers.indexOf("settings")];
    const contextStr = row[headers.indexOf("context")];

    let settings = {};
    try {
      settings = typeof settingsStr === "string" ? JSON.parse(settingsStr) : (settingsStr || {});
    } catch (e) {
      Logger.log("Error parsing settings: " + e.message);
    }

    // 2. Update status to 'processing'
    settings.validationStatus = "processing";
    const updates = {
      settings: JSON.stringify(settings),
      updatedOn: new Date().toISOString()
    };
    setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);

    // 3. Dispatch to Serverless
    const payload = {
      campaignId,
      fileUrl: settings.fileUrl || "",
      settings: settings,
      context: contextStr ? (typeof contextStr === "string" ? JSON.parse(contextStr) : contextStr) : {}
    };

    var validateUrl = resolveEngineUrl("/api/validate-campaign", settings.platform || "", channelToServerType(settings.channel));
    if (!validateUrl) {
      settings.validationStatus = "idle";
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, { settings: JSON.stringify(settings), updatedOn: new Date().toISOString() });
      return { success: false, error: "No eligible engine server for CAMPAIGN/EMAIL validate (check category/type/platform/status)." };
    }
    var fetchResult = fetchEngineJson(validateUrl, payload);
    var apiResult = fetchResult.body;

    return {
      success: apiResult.success || false,
      message: apiResult.message || "Email validation initiated",
      data: apiResult
    };

  } catch (error) {
    Logger.log("Error in validateCampaignEmails: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * Enrich a campaign's lead list
 * @param {Object} params - Campaign parameters
 */
function enrichCampaignLeads(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    // 1. Fetch campaign row
    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const row = result.data[0];
    const headers = result.headers;
    const settingsStr = row[headers.indexOf("settings")];
    const contextStr = row[headers.indexOf("context")];

    let settings = {};
    try {
      settings = typeof settingsStr === "string" ? JSON.parse(settingsStr) : (settingsStr || {});
    } catch (e) {
      Logger.log("Error parsing settings: " + e.message);
    }

    // 2. Update status to 'processing'
    settings.enrichmentStatus = "processing";
    const updates = {
      settings: JSON.stringify(settings),
      updatedOn: new Date().toISOString()
    };
    setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);

    // 3. Dispatch to Serverless
    const payload = {
      campaignId,
      fileUrl: settings.fileUrl || "",
      settings: settings,
      context: contextStr ? (typeof contextStr === "string" ? JSON.parse(contextStr) : contextStr) : {}
    };

    var enrichUrl = resolveEngineUrl("/api/enrich-campaign", settings.platform || "", channelToServerType(settings.channel));
    if (!enrichUrl) {
      settings.enrichmentStatus = "idle";
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, { settings: JSON.stringify(settings), updatedOn: new Date().toISOString() });
      return { success: false, error: "No eligible engine server for CAMPAIGN/EMAIL enrich (check category/type/platform/status)." };
    }
    var fetchResult = fetchEngineJson(enrichUrl, payload);
    var apiResult = fetchResult.body;

    return {
      success: apiResult.success || false,
      message: apiResult.message || "Lead enrichment initiated",
      data: apiResult
    };

  } catch (error) {
    Logger.log("Error in enrichCampaignLeads: " + error.message);
    return { success: false, error: error.message };
  }
}

/**
 * AI Personalize a campaign's email templates
 * @param {Object} params - Campaign parameters
 */
function personalizeCampaignEmails(params) {
  try {
    const { campaignId } = params;
    if (!campaignId) {
      return { success: false, error: "campaignId is required" };
    }

    // 1. Fetch campaign row
    const result = getRowsByColumn("campaigns", "campaignId", campaignId);
    if (!result.success || result.count === 0) {
      return { success: false, error: "Campaign not found" };
    }

    const row = result.data[0];
    const headers = result.headers;
    const settingsStr = row[headers.indexOf("settings")];
    const contextStr = row[headers.indexOf("context")];

    let settings = {};
    try {
      settings = typeof settingsStr === "string" ? JSON.parse(settingsStr) : (settingsStr || {});
    } catch (e) {
      Logger.log("Error parsing settings: " + e.message);
    }

    // 2. Update status to 'processing'
    settings.personalizationStatus = "processing";
    const updates = {
      settings: JSON.stringify(settings),
      updatedOn: new Date().toISOString()
    };
    setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, updates);

    // 3. Dispatch to Serverless
    const payload = {
      campaignId,
      fileUrl: settings.fileUrl || "",
      settings: settings,
      context: contextStr ? (typeof contextStr === "string" ? JSON.parse(contextStr) : contextStr) : {}
    };

    var personalizeUrl = resolveEngineUrl("/api/personalize-campaign", settings.platform || "", channelToServerType(settings.channel));
    if (!personalizeUrl) {
      settings.personalizationStatus = "idle";
      setMultipleCellDataByColumnSearch("campaigns", "campaignId", campaignId, { settings: JSON.stringify(settings), updatedOn: new Date().toISOString() });
      return { success: false, error: "No eligible engine server for CAMPAIGN/EMAIL personalize (check category/type/platform/status)." };
    }
    var fetchResult = fetchEngineJson(personalizeUrl, payload);
    var apiResult = fetchResult.body;

    return {
      success: apiResult.success || false,
      message: apiResult.message || "AI personalization initiated",
      data: apiResult
    };

  } catch (error) {
    Logger.log("Error in personalizeCampaignEmails: " + error.message);
    return { success: false, error: error.message };
  }
}


