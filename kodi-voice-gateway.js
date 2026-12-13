"use strict";
/**
 * kodi-voice-gateway.js
 *
 * Base44 no longer accepts account API keys on the entity REST API (HTTP 403
 * "account_api_key_blocked"). This module reroutes every bridge call that used to go to
 *   https://base44.app/api/apps/<KODI_APP_ID>/entities/<Entity>[/<id>]   (header api_key)
 * to the Kodi app backend function "kodiVoiceApi", authenticated with a shared secret.
 *
 * It wraps global fetch, so existing code keeps its exact request/response shapes:
 *   GET  list   -> JSON array          POST create -> JSON record
 *   PUT  update -> JSON record         errors      -> same HTTP status as the function
 *
 * Environment variables:
 *   KODI_VOICE_SHARED_SECRET  Required to enable the gateway. Same value as the Kodi app secret
 *                             KODI_VOICE_SHARED_SECRET.
 *   KODI_VOICE_API_URL        Optional. Defaults to
 *                             https://base44.app/api/apps/<BASE44_APP_ID>/functions/kodiVoiceApi
 *   BASE44_APP_ID             Kodi app id (defaults to the Kodi app).
 *
 * If KODI_VOICE_SHARED_SECRET is not set the gateway stays OFF and the old REST path is used
 * (which currently fails with 403). BASE44_API_KEY is no longer needed once the gateway is on.
 * Only the entities the function allow-lists are rerouted; anything else passes through untouched.
 */

try { require("dotenv").config(); } catch (e) { /* dotenv optional */ }

const KODI_APP_ID = process.env.BASE44_APP_ID || "69c1bcc966e03d26bd89d178";
const ENTITIES_PREFIX = "https://base44.app/api/apps/" + KODI_APP_ID + "/entities/";
const SECRET = String(process.env.KODI_VOICE_SHARED_SECRET || "").trim();
const API_URL = String(process.env.KODI_VOICE_API_URL || "").trim() ||
  "https://base44.app/api/apps/" + KODI_APP_ID + "/functions/kodiVoiceApi";
const REROUTED = new Set(["CallLog", "Contact", "Communication"]);
const GATEWAY_TIMEOUT_MS = 10000;

function parseEntityRequest(url, method) {
  if (typeof url !== "string" || !url.startsWith(ENTITIES_PREFIX)) return null;
  const rest = url.slice(ENTITIES_PREFIX.length);
  const qIndex = rest.indexOf("?");
  const pathPart = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  const query = new URLSearchParams(qIndex >= 0 ? rest.slice(qIndex + 1) : "");
  const segments = pathPart.split("/").filter(Boolean).map(decodeURIComponent);
  const entity = segments[0];
  if (!REROUTED.has(entity) || segments.length > 2) return null;
  const id = segments[1] || "";
  const verb = String(method || "GET").toUpperCase();
  if (verb === "GET" && !id) {
    return { action: "list", entity, sort: query.get("sort") || undefined,
      limit: query.get("limit") ? Number(query.get("limit")) : undefined,
      skip: query.get("skip") ? Number(query.get("skip")) : undefined };
  }
  if (verb === "POST" && !id) return { action: "create", entity };
  if (verb === "PUT" && id) return { action: "update", entity, id };
  return null; // anything else (e.g. GET by id, DELETE) is not supported by the function
}

function installGateway() {
  if (!SECRET) {
    console.log("Kodi voice gateway: OFF (KODI_VOICE_SHARED_SECRET not set) - using legacy REST with BASE44_API_KEY");
    return false;
  }
  if (globalThis.__kodiVoiceGatewayInstalled) return true;
  globalThis.__kodiVoiceGatewayInstalled = true;

  // Existing code short-circuits when BASE44_API_KEY is empty. The gateway does not need a key,
  // so put in a harmless placeholder (never sent anywhere) so those code paths still run.
  if (!process.env.BASE44_API_KEY) process.env.BASE44_API_KEY = "gateway-not-needed";

  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async function kodiGatewayFetch(input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const options = init || {};
    const parsed = parseEntityRequest(url, options.method);
    if (!parsed) return realFetch(input, init);

    const payload = { action: parsed.action, entity: parsed.entity };
    if (parsed.id) payload.id = parsed.id;
    if (parsed.action === "list") {
      if (parsed.sort) payload.sort = parsed.sort;
      if (Number.isFinite(parsed.limit)) payload.limit = parsed.limit;
      if (Number.isFinite(parsed.skip)) payload.skip = parsed.skip;
    } else {
      try { payload.data = options.body ? JSON.parse(options.body) : {}; }
      catch (e) { return jsonResponse(400, { error: "Invalid JSON body" }); }
    }

    const signals = [AbortSignal.timeout(GATEWAY_TIMEOUT_MS)];
    if (options.signal) signals.push(options.signal);
    // Network errors/timeouts reject exactly like a normal fetch, which callers already handle.
    const upstream = await realFetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Kodi-Voice-Secret": SECRET },
      body: JSON.stringify(payload),
      signal: AbortSignal.any(signals),
    });

    const text = await upstream.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch (e) { body = null; }
    if (!upstream.ok || !body || body.ok !== true) {
      const detail = body && body.error ? (body.error.code || "error") : "bad response";
      console.error("Kodi voice gateway: " + parsed.action + " " + parsed.entity + " failed HTTP " + upstream.status + " (" + detail + ")");
      return jsonResponse(upstream.ok ? 502 : upstream.status, body || { error: "Invalid gateway response" });
    }
    return jsonResponse(200, body.result);
  };
  console.log("Kodi voice gateway: ON -> " + API_URL.replace(/^https?:\/\//, "").split("/").slice(0, 1).join("") + " (functions/kodiVoiceApi)");
  return true;
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

installGateway();
module.exports = { installGateway, parseEntityRequest };
