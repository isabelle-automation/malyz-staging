// =====================================================================
// ARTEFATO DE DEPLOY gerado das fontes em supabase/functions (master 0c92aff)
// — NÃO editar aqui; edite as fontes e regenere.
// =====================================================================
// Função: google-calendar — DEPLOY NO PAINEL: criar a função com este
// nome e colar ESTE arquivo como conteúdo.
//   verify_jwt: ON (deploy padrão — só usuário autenticado do MALYZ;
//   o handler ainda valida a sessão e responde 401 sem usuário).
// Secrets (Edge Functions → Secrets): os mesmos da
// google-oauth-callback (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).
// =====================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

// ---------------------------------------------------------------------
// [bundle] _shared/google_oauth.ts
// ---------------------------------------------------------------------

// =====================================================================
// MALYZ — Núcleo compartilhado do OAuth do Google Calendar
// (LM-193/LM-202). SEM imports de propósito: toda dependência
// (ambiente, fetch, banco) é INJETADA pelos index.ts de cada função,
// para este arquivo ser testável com o endpoint do Google MOCADO
// (google_oauth_test.ts) sem rede e sem Supabase.
//
// Custódia (desenho aprovado, integracao-google-calendar-PREP.md):
// - O client_secret vive SÓ nos secrets das Edge Functions
//   (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). Sem eles, TUDO degrada
//   com erro claro 'not_configured' + log — nunca finge conexão.
// - O refresh_token vive SÓ na tabela google_calendar_tokens
//   (migração 077: RLS ativo, nenhuma policy — só o service_role das
//   funções toca nela). NENHUMA resposta desta camada contém
//   refresh_token.
// - Escopos (ESCOPO COMPLETO — decisão da CEO de 04/12/2026, mão
//   dupla): listar calendários (leitura) + `calendar.events` (ler E
//   escrever eventos). A leitura alimenta a importação (LM-202) e o
//   freeBusy; a ESCRITA mora em google_sync.ts: o MALYZ cria,
//   atualiza e apaga os eventos DAS PRÓPRIAS VISITAS na agenda
//   conectada — e a promessa da tela diz exatamente isso
//   (f.google.twoway). Conexões antigas, com grant só de leitura,
//   degradam com aviso ('write_scope_missing' + write_enabled:false
//   no status) até a dona reconectar — a leitura NUNCA quebra.
// =====================================================================

export const GOOGLE_SCOPE_EVENTS =
  "https://www.googleapis.com/auth/calendar.events";
export const GOOGLE_SCOPE_EVENTS_READONLY =
  "https://www.googleapis.com/auth/calendar.events.readonly";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  GOOGLE_SCOPE_EVENTS,
].join(" ");

/// O grant guardado no cofre inclui ESCRITA de eventos?
/// CUIDADO: o escopo só-leitura (".../calendar.events.readonly")
/// contém o de escrita como PREFIXO textual — a comparação é por
/// token exato separado por espaço, nunca por substring.
export function hasWriteScope(
  grantedScopes: string | null | undefined,
): boolean {
  if (!grantedScopes) return false;
  return grantedScopes.split(/\s+/).includes(GOOGLE_SCOPE_EVENTS);
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const FREEBUSY_URL = "https://www.googleapis.com/calendar/v3/freeBusy";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

// ---------------------------------------------------------------------
// Tipos das dependências injetadas
// ---------------------------------------------------------------------

export type EnvGetter = (name: string) => string | undefined;
export type FetchFn = typeof fetch;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface OAuthStateRow {
  id: string;
  company_id: string;
  app_user_id: string | null;
  return_to: string | null;
  expires_at: string;
  used_at: string | null;
}

export interface LinkRow {
  id: string;
  company_id: string;
  app_user_id: string | null;
  google_account_email: string | null;
  calendar_id: string | null;
  calendar_label: string | null;
  connected_at: string;
  revoked_at: string | null;
  last_import_at: string | null;
}

export interface TokenRow {
  link_id: string;
  refresh_token: string;
  access_token: string | null;
  access_token_expires_at: string | null;
  granted_scopes: string | null;
}

/// O mínimo de banco de que esta camada precisa. Os index.ts
/// implementam com o cliente service_role do Supabase; os testes
/// implementam em memória.
export interface GoogleDb {
  createState(row: {
    state_hash: string;
    company_id: string;
    app_user_id: string | null;
    return_to: string | null;
    expires_at: string;
  }): Promise<void>;
  findStateByHash(stateHash: string): Promise<OAuthStateRow | null>;
  markStateUsed(id: string): Promise<void>;
  /// Perfil de DONA ativo da usuária autenticada (a conexão é ato da
  /// dona — mesma regra do RLS de google_calendar_links).
  findOwnerProfile(
    authId: string,
  ): Promise<{ id: string; company_id: string } | null>;
  findActiveLink(companyId: string): Promise<LinkRow | null>;
  insertLink(row: {
    company_id: string;
    app_user_id: string | null;
    google_account_email: string | null;
  }): Promise<LinkRow>;
  updateLink(
    id: string,
    patch: Partial<{
      google_account_email: string | null;
      calendar_id: string | null;
      calendar_label: string | null;
      revoked_at: string | null;
      connected_at: string;
    }>,
  ): Promise<void>;
  getTokens(linkId: string): Promise<TokenRow | null>;
  upsertTokens(row: TokenRow): Promise<void>;
  deleteTokens(linkId: string): Promise<void>;
  // ---- LM-193 escopo completo (migração 078): escrita no Google ----
  /// A visita pronta para virar evento: cliente, serviço/duração e o
  /// fuso da empresa, resolvidos no servidor.
  getVisitForSync(visitId: string): Promise<VisitForSync | null>;
  getEventMap(visitId: string): Promise<EventMapRow | null>;
  upsertEventMap(row: EventMapUpsert): Promise<EventMapRow>;
  /// A FILA de retry: linhas pending/error da empresa com o retry
  /// vencido (next_retry_at nulo ou no passado).
  listDueEventMaps(
    companyId: string,
    nowIso: string,
    limit: number,
  ): Promise<EventMapRow[]>;
  /// O google_event_id de origem, se a visita NASCEU de uma
  /// importação do Google (decisão 'imported' da 042) — essas
  /// visitas nunca são empurradas de volta (regra R4 de
  /// google_sync.ts).
  findImportedGoogleEventId(visitId: string): Promise<string | null>;
}

export interface GoogleDeps {
  env: EnvGetter;
  fetchFn: FetchFn;
  db: GoogleDb;
  now?: () => Date;
  log?: (message: string) => void;
  randomState?: () => string;
}

export class GoogleApiError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super(`Google API error ${status}: ${body.slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }
}

export class GoogleRevokedError extends Error {
  constructor() {
    super("google_grant_revoked");
  }
}

// ---------------------------------------------------------------------
// Configuração (secrets) — degradação honesta
// ---------------------------------------------------------------------

export function readConfig(
  env: EnvGetter,
): { config: GoogleConfig } | { missing: string[] } {
  const clientId = env("GOOGLE_CLIENT_ID") ?? "";
  const clientSecret = env("GOOGLE_CLIENT_SECRET") ?? "";
  const missing: string[] = [];
  if (!clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (missing.length > 0) return { missing };
  const supabaseUrl = env("SUPABASE_URL") ?? "";
  const redirectUri = env("GOOGLE_REDIRECT_URI") ??
    `${supabaseUrl}/functions/v1/google-oauth-callback`;
  return { config: { clientId, clientSecret, redirectUri } };
}

function logLine(deps: GoogleDeps, message: string): void {
  (deps.log ?? console.error)(`[google-oauth] ${message}`);
}

// ---------------------------------------------------------------------
// State anti-CSRF (hash SHA-256 — o valor em claro só viaja na URL)
// ---------------------------------------------------------------------

export async function hashState(state: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(state),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function newOpaqueState(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function buildAuthUrl(config: GoogleConfig, state: string): string {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", config.clientId);
  u.searchParams.set("redirect_uri", config.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", GOOGLE_SCOPES);
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("include_granted_scopes", "true");
  u.searchParams.set("state", state);
  return u.toString();
}

// ---------------------------------------------------------------------
// Chamadas ao Google (fetch injetado — testável com mock)
// ---------------------------------------------------------------------

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string | null;
}

async function postToken(
  deps: GoogleDeps,
  params: Record<string, string>,
): Promise<TokenResponse> {
  const resp = await deps.fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const text = await resp.text();
  if (!resp.ok) throw new GoogleApiError(resp.status, text);
  const j = JSON.parse(text) as Record<string, unknown>;
  return {
    accessToken: String(j["access_token"] ?? ""),
    refreshToken: (j["refresh_token"] as string | undefined) ?? null,
    expiresIn: Number(j["expires_in"] ?? 3600),
    scope: (j["scope"] as string | undefined) ?? null,
  };
}

export function exchangeCode(
  deps: GoogleDeps,
  config: GoogleConfig,
  code: string,
): Promise<TokenResponse> {
  return postToken(deps, {
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    grant_type: "authorization_code",
  });
}

export function refreshAccessToken(
  deps: GoogleDeps,
  config: GoogleConfig,
  refreshToken: string,
): Promise<TokenResponse> {
  return postToken(deps, {
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
}

export async function fetchAccountEmail(
  deps: GoogleDeps,
  accessToken: string,
): Promise<string | null> {
  const resp = await deps.fetchFn(USERINFO_URL, {
    headers: { "Authorization": `Bearer ${accessToken}` },
  });
  if (!resp.ok) return null;
  const j = (await resp.json()) as Record<string, unknown>;
  const email = j["email"];
  return typeof email === "string" && email.includes("@") ? email : null;
}

export async function revokeGoogleToken(
  deps: GoogleDeps,
  token: string,
): Promise<void> {
  try {
    await deps.fetchFn(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
  } catch {
    // Revogação no Google é melhor esforço: o vínculo local é
    // encerrado de qualquer forma (a dona também pode revogar em
    // myaccount.google.com/permissions).
  }
}

export interface BusyInterval {
  start: string;
  end: string;
}

export async function fetchFreeBusy(
  deps: GoogleDeps,
  accessToken: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
): Promise<BusyInterval[]> {
  const resp = await deps.fetchFn(FREEBUSY_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      timeMin,
      timeMax,
      items: [{ id: calendarId }],
    }),
  });
  const text = await resp.text();
  if (!resp.ok) throw new GoogleApiError(resp.status, text);
  const j = JSON.parse(text) as {
    calendars?: Record<
      string,
      { busy?: Array<{ start: string; end: string }> }
    >;
  };
  const busy = j.calendars?.[calendarId]?.busy ?? [];
  return busy.map((b) => ({ start: b.start, end: b.end }));
}

// ---------------------------------------------------------------------
// Access token vigente (renova quando preciso; revogação vira estado)
// ---------------------------------------------------------------------

export async function freshAccessToken(
  deps: GoogleDeps,
  config: GoogleConfig,
  link: LinkRow,
  tokens: TokenRow,
): Promise<{ accessToken: string; expiresAt: string }> {
  const now = deps.now?.() ?? new Date();
  const expiresAt = tokens.access_token_expires_at
    ? new Date(tokens.access_token_expires_at)
    : null;
  if (
    tokens.access_token &&
    expiresAt &&
    expiresAt.getTime() > now.getTime() + 60_000
  ) {
    return {
      accessToken: tokens.access_token,
      expiresAt: expiresAt.toISOString(),
    };
  }
  let refreshed: TokenResponse;
  try {
    refreshed = await refreshAccessToken(deps, config, tokens.refresh_token);
  } catch (e) {
    if (e instanceof GoogleApiError && e.body.includes("invalid_grant")) {
      // A dona revogou no Google (ou o token morreu): encerra o
      // vínculo local em vez de tentar de novo em loop (PREP §5.2).
      await deps.db.updateLink(link.id, { revoked_at: now.toISOString() });
      await deps.db.deleteTokens(link.id);
      throw new GoogleRevokedError();
    }
    throw e;
  }
  const newExpiry = new Date(now.getTime() + refreshed.expiresIn * 1000);
  await deps.db.upsertTokens({
    link_id: link.id,
    refresh_token: refreshed.refreshToken ?? tokens.refresh_token,
    access_token: refreshed.accessToken,
    access_token_expires_at: newExpiry.toISOString(),
    granted_scopes: refreshed.scope ?? tokens.granted_scopes,
  });
  return {
    accessToken: refreshed.accessToken,
    expiresAt: newExpiry.toISOString(),
  };
}

// ---------------------------------------------------------------------
// Páginas HTML do retorno (o navegador da dona cai aqui)
// ---------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function resultPage(
  ok: boolean,
  title: string,
  message: string,
  returnTo: string | null,
): Response {
  const back = returnTo
    ? `<p style="margin-top:20px"><a href="${
      escapeHtml(returnTo)
    }" style="background:#1d4d33;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Voltar ao MALYZ</a></p>`
    : "";
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — MALYZ</title></head>
<body style="margin:0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#f7f3ea;color:#20302a">
<main style="max-width:520px;margin:12vh auto;padding:32px 24px;background:#fffdf8;border:1px solid #e4dcc8;border-radius:16px;text-align:center">
<div style="font-size:40px">${ok ? "✅" : "⚠️"}</div>
<h1 style="font-size:22px;margin:12px 0 8px">${escapeHtml(title)}</h1>
<p style="margin:0;line-height:1.5">${escapeHtml(message)}</p>
${back}
</main></body></html>`;
  return new Response(html, {
    status: ok ? 200 : 400,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------
// HANDLER DO RETORNO (GET — o Google redireciona o navegador para cá)
// ---------------------------------------------------------------------

export async function handleOAuthCallback(
  req: Request,
  deps: GoogleDeps,
): Promise<Response> {
  const url = new URL(req.url);
  const now = deps.now?.() ?? new Date();

  const cfg = readConfig(deps.env);
  if ("missing" in cfg) {
    logLine(
      deps,
      `callback recusado: secrets ausentes (${cfg.missing.join(", ")}) — ` +
        "a CEO precisa colar GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET nos secrets das Edge Functions.",
    );
    return resultPage(
      false,
      "Integração ainda não ativada",
      "A conexão com o Google Agenda ainda não foi ativada no servidor do MALYZ. Avise a equipe MALYZ e tente de novo depois.",
      null,
    );
  }
  const config = cfg.config;

  const googleError = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (googleError || !code || !state) {
    logLine(deps, `callback sem código (error=${googleError ?? "ausente"})`);
    return resultPage(
      false,
      "Conexão não concluída",
      "O Google não confirmou a conexão. Volte ao MALYZ e toque em Conectar Google Agenda para tentar de novo.",
      null,
    );
  }

  const stateRow = await deps.db.findStateByHash(await hashState(state));
  if (
    !stateRow ||
    stateRow.used_at !== null ||
    new Date(stateRow.expires_at).getTime() <= now.getTime()
  ) {
    logLine(deps, "callback com state inválido/expirado/já usado");
    return resultPage(
      false,
      "Link de conexão expirado",
      "Este retorno de conexão não é mais válido. Volte ao MALYZ e toque em Conectar Google Agenda para gerar um novo.",
      stateRow?.return_to ?? null,
    );
  }
  // Consome o state ANTES da troca: retorno repetido não reprocessa.
  await deps.db.markStateUsed(stateRow.id);

  let tokens: TokenResponse;
  try {
    tokens = await exchangeCode(deps, config, code);
  } catch (e) {
    logLine(
      deps,
      `troca código→token falhou: ${e instanceof Error ? e.message : e}`,
    );
    return resultPage(
      false,
      "Conexão não concluída",
      "Não consegui confirmar a conexão com o Google agora. Volte ao MALYZ e tente de novo.",
      stateRow.return_to,
    );
  }

  const email = await fetchAccountEmail(deps, tokens.accessToken);

  // Um vínculo ATIVO por empresa: reconectar atualiza a mesma linha.
  const existing = await deps.db.findActiveLink(stateRow.company_id);
  let link: LinkRow;
  if (existing) {
    await deps.db.updateLink(existing.id, {
      google_account_email: email ?? existing.google_account_email,
      revoked_at: null,
      connected_at: now.toISOString(),
    });
    link = {
      ...existing,
      google_account_email: email ?? existing.google_account_email,
      revoked_at: null,
    };
  } else {
    link = await deps.db.insertLink({
      company_id: stateRow.company_id,
      app_user_id: stateRow.app_user_id,
      google_account_email: email,
    });
  }

  const priorTokens = await deps.db.getTokens(link.id);
  const refreshToken = tokens.refreshToken ?? priorTokens?.refresh_token ??
    null;
  if (!refreshToken) {
    // Sem refresh token não há custódia possível (o consentimento foi
    // sem access_type offline efetivo). Honesto: não finge conexão.
    logLine(
      deps,
      "Google não devolveu refresh_token na troca — conexão não persistida",
    );
    return resultPage(
      false,
      "Conexão não concluída",
      "O Google não liberou o acesso contínuo da sua agenda. Volte ao MALYZ e toque em Conectar Google Agenda para tentar de novo.",
      stateRow.return_to,
    );
  }

  await deps.db.upsertTokens({
    link_id: link.id,
    refresh_token: refreshToken,
    access_token: tokens.accessToken,
    access_token_expires_at: new Date(now.getTime() + tokens.expiresIn * 1000)
      .toISOString(),
    granted_scopes: tokens.scope,
  });

  logLine(
    deps,
    `vínculo Google conectado (empresa ${stateRow.company_id}, conta ${
      email ?? "?"
    })`,
  );
  return resultPage(
    true,
    "Google Agenda conectado",
    email
      ? `Sua conta ${email} foi conectada ao MALYZ. Já pode voltar e importar sua agenda.`
      : "Sua conta Google foi conectada ao MALYZ. Já pode voltar e importar sua agenda.",
    stateRow.return_to,
  );
}

// ---------------------------------------------------------------------
// HANDLER DAS AÇÕES DO APP (POST autenticado — google-calendar)
// ---------------------------------------------------------------------

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/// Alias público para os handlers vizinhos (google_sync.ts responde
/// no mesmo formato/CORS desta porta).
export const jsonResponse = json;
export const calendarCorsHeaders = corsHeaders;

// ---------------------------------------------------------------------
// Conexão resolvida (config + perfil + vínculo + tokens) — o caminho
// comum das ações que operam sobre a agenda conectada (sync).
// Devolve a Response de erro pronta quando algo falta, no mesmo
// vocabulário das demais ações (not_configured / owner_required /
// not_connected) — nunca finge conexão.
// ---------------------------------------------------------------------

export interface ResolvedConnection {
  config: GoogleConfig;
  profile: { id: string; company_id: string };
  link: LinkRow;
  tokens: TokenRow;
}

export async function resolveConnection(
  deps: GoogleDeps,
  authUserId: string,
): Promise<{ conn: ResolvedConnection } | { response: Response }> {
  const cfg = readConfig(deps.env);
  if ("missing" in cfg) {
    logLine(
      deps,
      `sync recusado: secrets ausentes (${cfg.missing.join(", ")})`,
    );
    return { response: json({ ok: false, error: "not_configured" }) };
  }
  const profile = await deps.db.findOwnerProfile(authUserId);
  if (!profile) {
    return { response: json({ ok: false, error: "owner_required" }, 403) };
  }
  const link = await deps.db.findActiveLink(profile.company_id);
  if (!link) return { response: json({ ok: false, error: "not_connected" }) };
  const tokens = await deps.db.getTokens(link.id);
  if (!tokens) return { response: json({ ok: false, error: "not_connected" }) };
  return { conn: { config: cfg.config, profile, link, tokens } };
}

export async function handleCalendarAction(
  req: Request,
  deps: GoogleDeps,
  authUserId: string | null,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!authUserId) return json({ ok: false, error: "unauthorized" }, 401);

  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const action = payload["action"];

  const cfg = readConfig(deps.env);
  const now = deps.now?.() ?? new Date();

  // status responde mesmo sem secrets (configured:false) — é assim
  // que a tela distingue "integração não ativada" de "não conectado".
  if (action === "status") {
    const profile = await deps.db.findOwnerProfile(authUserId);
    if (!profile) {
      return json({
        ok: true,
        configured: !("missing" in cfg),
        connected: false,
      });
    }
    const link = await deps.db.findActiveLink(profile.company_id);
    // write_enabled: o grant em custódia inclui ESCRITA? Conexões
    // anteriores ao escopo completo guardam grant só de leitura —
    // a tela avisa e oferece reconectar (nunca quebra a leitura).
    const statusTokens = link ? await deps.db.getTokens(link.id) : null;
    return json({
      ok: true,
      configured: !("missing" in cfg),
      connected: link !== null,
      write_enabled: hasWriteScope(statusTokens?.granted_scopes),
      email: link?.google_account_email ?? null,
      calendar_id: link?.calendar_id ?? null,
      calendar_label: link?.calendar_label ?? null,
      connected_at: link?.connected_at ?? null,
      last_import_at: link?.last_import_at ?? null,
    });
  }

  if ("missing" in cfg) {
    logLine(
      deps,
      `ação ${String(action)} recusada: secrets ausentes (${
        cfg.missing.join(", ")
      })`,
    );
    return json({ ok: false, error: "not_configured" });
  }
  const config = cfg.config;

  const profile = await deps.db.findOwnerProfile(authUserId);
  if (!profile) return json({ ok: false, error: "owner_required" }, 403);

  if (action === "start") {
    const state = (deps.randomState ?? newOpaqueState)();
    const returnTo = typeof payload["return_to"] === "string"
      ? (payload["return_to"] as string).slice(0, 500)
      : null;
    await deps.db.createState({
      state_hash: await hashState(state),
      company_id: profile.company_id,
      app_user_id: profile.id,
      return_to: returnTo,
      expires_at: new Date(now.getTime() + 10 * 60_000).toISOString(),
    });
    return json({ ok: true, url: buildAuthUrl(config, state) });
  }

  const link = await deps.db.findActiveLink(profile.company_id);
  if (!link) return json({ ok: false, error: "not_connected" });

  if (action === "disconnect") {
    const tokens = await deps.db.getTokens(link.id);
    if (tokens) {
      await revokeGoogleToken(deps, tokens.refresh_token);
      await deps.db.deleteTokens(link.id);
    }
    await deps.db.updateLink(link.id, { revoked_at: now.toISOString() });
    return json({ ok: true });
  }

  if (action === "access_token" || action === "busy") {
    const tokens = await deps.db.getTokens(link.id);
    if (!tokens) return json({ ok: false, error: "not_connected" });
    let fresh: { accessToken: string; expiresAt: string };
    try {
      fresh = await freshAccessToken(deps, config, link, tokens);
    } catch (e) {
      if (e instanceof GoogleRevokedError) {
        return json({ ok: false, error: "revoked" });
      }
      logLine(
        deps,
        `renovação do access token falhou: ${
          e instanceof Error ? e.message : e
        }`,
      );
      return json({ ok: false, error: "provider_error" });
    }
    if (action === "access_token") {
      // O access token (vida curta, só leitura) é o que o app consome
      // via GoogleAccessTokenProvider. O refresh NUNCA sai daqui.
      return json({
        ok: true,
        access_token: fresh.accessToken,
        expires_at: fresh.expiresAt,
      });
    }
    // busy: leitura de conflito (freeBusy) com o token em custódia.
    const timeMin = payload["time_min"];
    const timeMax = payload["time_max"];
    if (typeof timeMin !== "string" || typeof timeMax !== "string") {
      return json({ ok: false, error: "invalid_payload" }, 400);
    }
    const calendarId = (link.calendar_id ?? "primary") as string;
    try {
      const busy = await fetchFreeBusy(
        deps,
        fresh.accessToken,
        calendarId,
        timeMin,
        timeMax,
      );
      return json({ ok: true, calendar_id: calendarId, busy });
    } catch (e) {
      logLine(deps, `freeBusy falhou: ${e instanceof Error ? e.message : e}`);
      return json({ ok: false, error: "provider_error" });
    }
  }

  return json({ ok: false, error: "unknown_action" }, 400);
}

// ---------------------------------------------------------------------
// [bundle] _shared/google_sync.ts
// ---------------------------------------------------------------------

// =====================================================================
// MALYZ — Escrita visitas → Google Calendar (LM-193 ESCOPO COMPLETO,
// decisão da CEO de 04/12/2026: mão dupla). SEM imports de runtime de
// fora deste pacote: as dependências (ambiente, fetch, banco) são as
// MESMAS injetadas em google_oauth.ts, para testar tudo com o
// endpoint do Google MOCADO (google_sync_test.ts).
//
// A base (vínculo, custódia, renovação) é de google_oauth.ts; aqui
// mora SÓ a perna de escrita: transformar a visita no evento,
// criar/atualizar/apagar no Google e manter o mapa google_event_map
// (migração 078) — que é também a FILA de retry.
//
// REGRAS DA MÃO DUPLA (explícitas — são o contrato desta camada):
// R1. A VISITA É A FONTE DA VERDADE. O evento no Google é um espelho
//     da visita; nada que aconteça no Google altera a visita.
// R2. Todo evento criado pelo MALYZ carrega
//     extendedProperties.private {malyz_origin: 'malyz',
//     malyz_visit_id: <id>} — a importação (LM-202, lib/
//     google_calendar.dart) IGNORA esses eventos: eles nunca voltam
//     como proposta de importação. O mapa é a segunda trava (e a
//     prova no banco).
// R3. Edição feita NO GOOGLE num evento do MALYZ NÃO sobrescreve a
//     visita (consequência de R1+R2). No push seguinte, a divergência
//     é DETECTADA (o `updated` do evento difere do guardado e o
//     conteúdo difere do pushed_hash), registrada em
//     external_edit_at para a dona ver, e o evento é SOBRESCRITO com
//     os dados da visita.
// R4. Visita que NASCEU de uma importação do Google (decisão
//     'imported' em google_event_decisions, migração 042) NUNCA é
//     empurrada de volta — seria duplicar, na agenda da dona, o
//     evento que ela mesma já tinha lá.
// R5. IDEMPOTÊNCIA: reprocessar é seguro. pushed_hash igual ao
//     conteúdo atual da visita = nada a fazer; apagar evento já
//     apagado (404/410 do Google) = sucesso; visita cancelada sem
//     evento = nada a fazer.
// R6. Falha do Google NÃO é falha da visita: a linha do mapa vira a
//     fila (sync_status='error', attempts+1, next_retry_at com
//     backoff 5min × 2^(n-1), teto 6h) e a ação sync_pending drena
//     as linhas vencidas. Grant revogado encerra o vínculo (mesma
//     semântica da leitura, via freshAccessToken).
// R7. Grant SEM escopo de escrita (conexões antigas, só leitura):
//     sync responde 'write_scope_missing' e NÃO cria linha no mapa
//     nem chama a API de eventos — a dona reconecta e o grant novo
//     destrava a escrita. A leitura segue intacta.
// =====================================================================

const EVENTS_BASE = "https://www.googleapis.com/calendar/v3/calendars";
const DEFAULT_DURATION_MINUTES = 120;

// ---------------------------------------------------------------------
// Tipos do banco (migrações 000/007/042/049/078)
// ---------------------------------------------------------------------

export interface VisitForSync {
  id: string;
  company_id: string;
  status: string; // scheduled | done | cancelled
  date: string | null; // AAAA-MM-DD
  start_time: string | null; // HH:MM ou HH:MM:SS (fuso da empresa)
  client_name: string | null;
  client_address: string | null;
  service_name: string | null;
  duration_minutes: number | null;
  company_timezone: string; // companies.timezone (049)
}

export interface EventMapRow {
  id: string;
  company_id: string;
  link_id: string | null;
  visit_id: string;
  google_event_id: string | null;
  google_calendar_id: string | null;
  sync_status: "synced" | "pending" | "error" | "deleted";
  pushed_hash: string | null;
  google_updated_at: string | null;
  external_edit_at: string | null;
  attempts: number;
  last_error: string | null;
  next_retry_at: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export type EventMapUpsert =
  & Omit<EventMapRow, "id" | "created_at" | "updated_at">
  & { id?: string };

// ---------------------------------------------------------------------
// Conteúdo do evento (a visita virando evento do Google)
// ---------------------------------------------------------------------

export interface GoogleEventPayload {
  summary: string;
  description: string;
  location?: string;
  start: { dateTime: string; timeZone: string } | { date: string };
  end: { dateTime: string; timeZone: string } | { date: string };
  extendedProperties: {
    private: { malyz_origin: string; malyz_visit_id: string };
  };
}

function normalizeTime(t: string): string {
  // 'HH:MM:SS' → 'HH:MM'; 'HH:MM' fica.
  return t.slice(0, 5);
}

function addMinutes(
  date: string,
  time: string,
  minutes: number,
): { date: string; time: string } {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm + minutes));
  const p = (v: number) => String(v).padStart(2, "0");
  return {
    date: `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${
      p(dt.getUTCDate())
    }`,
    time: `${p(dt.getUTCHours())}:${p(dt.getUTCMinutes())}`,
  };
}

function nextDate(date: string): string {
  return addMinutes(date, "00:00", 24 * 60).date;
}

export function eventSummary(visit: VisitForSync): string {
  const service = visit.service_name?.trim() || "Faxina";
  const client = visit.client_name?.trim();
  return client ? `${service} — ${client}` : `${service} (MALYZ)`;
}

export function buildEventPayload(visit: VisitForSync): GoogleEventPayload {
  const duration = visit.duration_minutes && visit.duration_minutes > 0
    ? visit.duration_minutes
    : DEFAULT_DURATION_MINUTES;
  const base: Omit<GoogleEventPayload, "start" | "end"> = {
    summary: eventSummary(visit),
    description: "Evento criado pelo MALYZ a partir da agenda da empresa. " +
      "Edições feitas aqui não alteram a visita no MALYZ — a visita é a fonte da verdade.",
    extendedProperties: {
      private: { malyz_origin: "malyz", malyz_visit_id: visit.id },
    },
  };
  if (visit.client_address?.trim()) base.location = visit.client_address.trim();
  if (!visit.date) throw new Error("visita sem data não vira evento");
  if (visit.start_time) {
    const startTime = normalizeTime(visit.start_time);
    const end = addMinutes(visit.date, startTime, duration);
    return {
      ...base,
      start: {
        dateTime: `${visit.date}T${startTime}:00`,
        timeZone: visit.company_timezone,
      },
      end: {
        dateTime: `${end.date}T${end.time}:00`,
        timeZone: visit.company_timezone,
      },
    };
  }
  // Sem horário: evento de dia inteiro (o Google pede o fim EXCLUSIVO).
  return {
    ...base,
    start: { date: visit.date },
    end: { date: nextDate(visit.date) },
  };
}

/// Hash do conteúdo RELEVANTE da visita — é o pushed_hash do mapa.
/// Inclui status de propósito: concluir não muda o evento, mas
/// cancelar é tratado antes (apaga), então o hash cobre o que o
/// evento mostra: título, local, data, horário e duração.
export async function eventContentHash(visit: VisitForSync): Promise<string> {
  const duration = visit.duration_minutes && visit.duration_minutes > 0
    ? visit.duration_minutes
    : DEFAULT_DURATION_MINUTES;
  const canonical = [
    visit.date ?? "",
    visit.start_time ? normalizeTime(visit.start_time) : "",
    String(duration),
    eventSummary(visit),
    visit.client_address?.trim() ?? "",
  ].join("|");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------------------------------------------------------------------
// Chamadas à API de eventos (fetch injetado — testável com mock)
// ---------------------------------------------------------------------

interface GoogleEvent {
  id: string;
  updated?: string;
  summary?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  extendedProperties?: { private?: Record<string, string> };
}

async function eventsFetch(
  deps: GoogleDeps,
  accessToken: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; event: GoogleEvent | null }> {
  let resp: Response;
  try {
    resp = await deps.fetchFn(url, {
      method,
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    // Rede caiu no meio: vira GoogleApiError status 0 para cair na
    // FILA (R6), nunca num 500 seco.
    throw new GoogleApiError(
      0,
      `network: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const text = await resp.text();
  if (!resp.ok) throw new GoogleApiError(resp.status, text);
  if (!text) return { status: resp.status, event: null };
  return { status: resp.status, event: JSON.parse(text) as GoogleEvent };
}

/// Qualquer erro de provedor (HTTP ou rede) vira GoogleApiError para
/// a fila tratar de um jeito só.
function asGoogleError(e: unknown): GoogleApiError {
  if (e instanceof GoogleApiError) return e;
  return new GoogleApiError(0, e instanceof Error ? e.message : String(e));
}

function eventUrl(calendarId: string, eventId?: string): string {
  const base = `${EVENTS_BASE}/${encodeURIComponent(calendarId)}/events`;
  return eventId ? `${base}/${encodeURIComponent(eventId)}` : base;
}

// ---------------------------------------------------------------------
// Resultado de um push
// ---------------------------------------------------------------------

export type SyncOutcome =
  | { ok: true; action: "created" | "updated" | "deleted" }
  | {
    ok: true;
    action: "skipped";
    reason: "unchanged" | "imported" | "not_synced" | "no_date";
  }
  | {
    ok: false;
    error:
      | "visit_not_found"
      | "forbidden"
      | "write_scope_missing"
      | "revoked"
      | "provider_error";
    queued?: boolean;
  };

function logLineSync(deps: GoogleDeps, message: string): void {
  (deps.log ?? console.error)(`[google-sync] ${message}`);
}

function backoffMinutes(attempts: number): number {
  return Math.min(5 * 2 ** Math.max(0, attempts - 1), 360);
}

// ---------------------------------------------------------------------
// O push de UMA visita (o coração da mão dupla)
// ---------------------------------------------------------------------

export async function syncVisitCore(
  deps: GoogleDeps,
  conn: {
    config: Parameters<typeof freshAccessToken>[1];
    link: LinkRow;
    tokens: TokenRow;
  },
  visitId: string,
): Promise<SyncOutcome> {
  const now = deps.now?.() ?? new Date();
  const { config, link, tokens } = conn;

  const visit = await deps.db.getVisitForSync(visitId);
  if (!visit) return { ok: false, error: "visit_not_found" };
  if (visit.company_id !== link.company_id) {
    // A função só empurra visita da empresa do vínculo da chamadora.
    logLineSync(deps, `sync recusado: visita ${visitId} é de outra empresa`);
    return { ok: false, error: "forbidden" };
  }

  // R4: nasceu de importação do Google → nunca volta para lá.
  const importedFrom = await deps.db.findImportedGoogleEventId(visitId);
  if (importedFrom) return { ok: true, action: "skipped", reason: "imported" };

  const existing = await deps.db.getEventMap(visitId);
  const calendarId = link.calendar_id ?? "primary";

  // Cancelada: apaga o evento (se houver) e encerra a linha do mapa.
  if (visit.status === "cancelled") {
    const mapRow = existing;
    if (!mapRow?.google_event_id || mapRow.sync_status === "deleted") {
      // Sem evento — ou já apagado numa sincronização anterior:
      // cancelar de novo é no-op (R5).
      return { ok: true, action: "skipped", reason: "not_synced" };
    }
    // R7 também no DELETE: apagar com grant só de leitura seria um
    // 403 em loop na fila — avisa e não tenta.
    if (!hasWriteScope(tokens.granted_scopes)) {
      return { ok: false, error: "write_scope_missing" };
    }
    const eventId: string = mapRow.google_event_id;
    let fresh;
    try {
      fresh = await freshAccessToken(deps, config, link, tokens);
    } catch (e) {
      if (e instanceof GoogleRevokedError) {
        return { ok: false, error: "revoked" };
      }
      return await queueFailure(deps, mapRow, asGoogleError(e), now);
    }
    try {
      await eventsFetch(
        deps,
        fresh.accessToken,
        "DELETE",
        eventUrl(calendarId, eventId),
      );
    } catch (e) {
      if (
        e instanceof GoogleApiError && (e.status === 404 || e.status === 410)
      ) {
        // R5: já não existe no Google — apagar de novo é sucesso.
      } else if (e instanceof GoogleApiError) {
        return await queueFailure(deps, mapRow, e, now);
      } else throw e;
    }
    await deps.db.upsertEventMap({
      ...mapRow,
      sync_status: "deleted",
      attempts: 0,
      last_error: null,
      next_retry_at: null,
      last_synced_at: now.toISOString(),
    });
    return { ok: true, action: "deleted" };
  }

  // R7: sem escopo de escrita, nem mapa nem chamada — só o aviso.
  if (!hasWriteScope(tokens.granted_scopes)) {
    return { ok: false, error: "write_scope_missing" };
  }

  if (!visit.date) return { ok: true, action: "skipped", reason: "no_date" };

  const hash = await eventContentHash(visit);
  if (
    existing?.google_event_id &&
    existing.sync_status === "synced" &&
    existing.pushed_hash === hash
  ) {
    // R5: reprocessar sem mudança não chama o Google.
    return { ok: true, action: "skipped", reason: "unchanged" };
  }

  const payload = buildEventPayload(visit);
  const baseRow: EventMapUpsert = existing ?? {
    company_id: visit.company_id,
    link_id: link.id,
    visit_id: visit.id,
    google_event_id: null,
    google_calendar_id: calendarId,
    sync_status: "pending",
    pushed_hash: null,
    google_updated_at: null,
    external_edit_at: null,
    attempts: 0,
    last_error: null,
    next_retry_at: null,
    last_synced_at: null,
  };

  let fresh;
  try {
    fresh = await freshAccessToken(deps, config, link, tokens);
  } catch (e) {
    if (e instanceof GoogleRevokedError) return { ok: false, error: "revoked" };
    return await queueFailure(deps, baseRow, asGoogleError(e), now);
  }

  try {
    if (existing?.google_event_id) {
      // Atualização: lê o evento antes (detectar edição no Google —
      // R3 — e o sumiço dele, que vira recriação).
      let current: GoogleEvent | null = null;
      try {
        current = (await eventsFetch(
          deps,
          fresh.accessToken,
          "GET",
          eventUrl(calendarId, existing.google_event_id),
        )).event;
      } catch (e) {
        if (
          !(e instanceof GoogleApiError &&
            (e.status === 404 || e.status === 410))
        ) throw e;
      }
      if (current) {
        let externalEditAt = existing.external_edit_at;
        const googleMoved = existing.google_updated_at &&
          current.updated &&
          current.updated !== existing.google_updated_at;
        if (googleMoved) {
          const googleHash = await eventContentHash(
            visitFromGoogleEvent(visit, current),
          );
          if (googleHash !== existing.pushed_hash) {
            // R3: editaram NO GOOGLE. Registra — e a visita vence:
            // o PATCH abaixo sobrescreve com os dados dela.
            externalEditAt = now.toISOString();
            logLineSync(
              deps,
              `evento ${existing.google_event_id} editado no Google; a visita ${visit.id} prevalece (R3)`,
            );
          }
        }
        const { event } = await eventsFetch(
          deps,
          fresh.accessToken,
          "PATCH",
          eventUrl(calendarId, existing.google_event_id),
          payload,
        );
        await deps.db.upsertEventMap({
          ...baseRow,
          link_id: link.id,
          google_event_id: existing.google_event_id,
          google_calendar_id: calendarId,
          sync_status: "synced",
          pushed_hash: hash,
          google_updated_at: event?.updated ?? null,
          external_edit_at: externalEditAt,
          attempts: 0,
          last_error: null,
          next_retry_at: null,
          last_synced_at: now.toISOString(),
        });
        return { ok: true, action: "updated" };
      }
      // Caiu do Google (apagado lá): recria do zero, mesmo mapa.
      const { event } = await eventsFetch(
        deps,
        fresh.accessToken,
        "POST",
        eventUrl(calendarId),
        payload,
      );
      if (!event?.id) {
        throw new GoogleApiError(502, "create sem id na resposta");
      }
      await deps.db.upsertEventMap({
        ...baseRow,
        link_id: link.id,
        google_event_id: event.id,
        google_calendar_id: calendarId,
        sync_status: "synced",
        pushed_hash: hash,
        google_updated_at: event.updated ?? null,
        attempts: 0,
        last_error: null,
        next_retry_at: null,
        last_synced_at: now.toISOString(),
      });
      return { ok: true, action: "created" };
    }

    const { event } = await eventsFetch(
      deps,
      fresh.accessToken,
      "POST",
      eventUrl(calendarId),
      payload,
    );
    if (!event?.id) throw new GoogleApiError(502, "create sem id na resposta");
    await deps.db.upsertEventMap({
      ...baseRow,
      link_id: link.id,
      google_event_id: event.id,
      google_calendar_id: calendarId,
      sync_status: "synced",
      pushed_hash: hash,
      google_updated_at: event.updated ?? null,
      attempts: 0,
      last_error: null,
      next_retry_at: null,
      last_synced_at: now.toISOString(),
    });
    return { ok: true, action: "created" };
  } catch (e) {
    if (e instanceof GoogleApiError) {
      if (e.status === 403) {
        // Grant sem permissão de escrita na prática (ex.: escopo
        // aceito parcialmente no consentimento) — mesmo aviso de R7.
        logLineSync(
          deps,
          `Google recusou a escrita com 403 (visita ${visit.id})`,
        );
        return { ok: false, error: "write_scope_missing" };
      }
      return await queueFailure(deps, baseRow, e, now);
    }
    throw e;
  }
}

/// Reconstrói uma "visita equivalente" a partir do evento ATUAL do
/// Google, só para comparar o conteúdo com o pushed_hash (R3): se o
/// que está no Google difere do que o MALYZ empurrou, houve edição
/// externa. Campos que o Google não guarda (serviço/cliente) vêm da
/// visita — a comparação cobre título, local, data, horário e
/// duração, que é o que uma edição manual no Google muda.
function visitFromGoogleEvent(
  visit: VisitForSync,
  ev: GoogleEvent,
): VisitForSync {
  const out: VisitForSync = { ...visit };
  const startDateTime = ev.start?.dateTime;
  const startDate = ev.start?.date;
  if (startDateTime) {
    out.date = startDateTime.slice(0, 10);
    out.start_time = startDateTime.slice(11, 16);
    const endDateTime = ev.end?.dateTime;
    if (endDateTime) {
      const start = new Date(startDateTime).getTime();
      const end = new Date(endDateTime).getTime();
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        out.duration_minutes = Math.round((end - start) / 60000);
      }
    }
  } else if (startDate) {
    out.date = startDate;
    out.start_time = null;
  }
  if (typeof ev.summary === "string" && ev.summary !== eventSummary(visit)) {
    // Título mexido no Google: força a divergência do hash marcando
    // o nome da cliente como editado (o hash cobre o título inteiro
    // via eventSummary — é o canal que temos para compará-lo).
    out.client_name = `__editado__ ${ev.summary}`;
  }
  if (typeof ev.location === "string") out.client_address = ev.location;
  return out;
}

async function queueFailure(
  deps: GoogleDeps,
  base: EventMapUpsert,
  e: GoogleApiError,
  now: Date,
): Promise<SyncOutcome> {
  const attempts = base.attempts + 1;
  await deps.db.upsertEventMap({
    ...base,
    sync_status: "error",
    attempts,
    last_error: `Google API error ${e.status}: ${e.body.slice(0, 200)}`,
    next_retry_at: new Date(now.getTime() + backoffMinutes(attempts) * 60000)
      .toISOString(),
  });
  logLineSync(
    deps,
    `push da visita ${base.visit_id} falhou (${e.status}); retry ${attempts} enfileirado`,
  );
  return { ok: false, error: "provider_error", queued: true };
}

// ---------------------------------------------------------------------
// Drenar a fila (sync_pending)
// ---------------------------------------------------------------------

export async function syncPendingCore(
  deps: GoogleDeps,
  conn: {
    config: Parameters<typeof freshAccessToken>[1];
    link: LinkRow;
    tokens: TokenRow;
  },
  limit = 20,
): Promise<
  { processed: number; synced: number; failed: number; skipped: number } | {
    error: string;
  }
> {
  if (!hasWriteScope(conn.tokens.granted_scopes)) {
    return { error: "write_scope_missing" };
  }
  const now = deps.now?.() ?? new Date();
  const due = await deps.db.listDueEventMaps(
    conn.link.company_id,
    now.toISOString(),
    limit,
  );
  let synced = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of due) {
    const outcome = await syncVisitCore(deps, conn, row.visit_id);
    if (
      outcome.ok &&
      (outcome.action === "created" || outcome.action === "updated" ||
        outcome.action === "deleted")
    ) synced++;
    else if (outcome.ok) skipped++;
    else failed++;
    // Revogação no meio da fila: o vínculo morreu — para de drenar.
    if (!outcome.ok && outcome.error === "revoked") break;
  }
  return { processed: due.length, synced, failed, skipped };
}

// ---------------------------------------------------------------------
// HANDLER DAS AÇÕES DE SYNC (POST autenticado — google-calendar)
// O index.ts roteia sync_visit/sync_pending para cá; o restante fica
// em handleCalendarAction (google_oauth.ts).
// ---------------------------------------------------------------------

export async function handleSyncAction(
  req: Request,
  deps: GoogleDeps,
  authUserId: string | null,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers":
          "authorization, x-client-info, apikey, content-type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
      },
    });
  }
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }
  if (!authUserId) {
    return jsonResponse({ ok: false, error: "unauthorized" }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }
  const action = payload["action"];
  if (action !== "sync_visit" && action !== "sync_pending") {
    return jsonResponse({ ok: false, error: "unknown_action" }, 400);
  }

  const resolved = await resolveConnection(deps, authUserId);
  if ("response" in resolved) return resolved.response;
  const { conn } = resolved;

  if (action === "sync_pending") {
    const result = await syncPendingCore(deps, conn);
    if ("error" in result) {
      return jsonResponse({ ok: false, error: result.error });
    }
    return jsonResponse({ ok: true, ...result });
  }

  const visitId = payload["visit_id"];
  if (typeof visitId !== "string" || visitId.length === 0) {
    return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
  }
  const outcome = await syncVisitCore(deps, conn, visitId);
  if (outcome.ok) {
    return outcome.action === "skipped"
      ? jsonResponse({ ok: true, synced: false, reason: outcome.reason })
      : jsonResponse({ ok: true, synced: true, action: outcome.action });
  }
  const status = outcome.error === "visit_not_found"
    ? 404
    : outcome.error === "forbidden"
    ? 403
    : 200;
  return jsonResponse(
    {
      ok: false,
      error: outcome.error,
      ...(outcome.queued ? { queued: true } : {}),
    },
    status,
  );
}

// ---------------------------------------------------------------------
// [bundle] _shared/google_db.ts
// ---------------------------------------------------------------------

// =====================================================================
// MALYZ — Implementação de GoogleDb sobre o Supabase (service_role).
// Usada SOMENTE pelas Edge Functions google-oauth-callback e
// google-calendar. O service_role opera fora do RLS — é ele quem
// toca em google_calendar_tokens e google_oauth_states (migração
// 077: nenhuma policy para anon/authenticated). A chave service_role
// é injetada pelo próprio Supabase no ambiente da função
// (SUPABASE_SERVICE_ROLE_KEY) — nunca está no app nem no git.
// =====================================================================

// deno-lint-ignore no-explicit-any
type Client = ReturnType<typeof createClient<any>>;

export function serviceClient(): Client {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  );
}

export class SupabaseGoogleDb implements GoogleDb {
  private readonly db: Client;
  constructor(db?: Client) {
    this.db = db ?? serviceClient();
  }

  async createState(row: {
    state_hash: string;
    company_id: string;
    app_user_id: string | null;
    return_to: string | null;
    expires_at: string;
  }): Promise<void> {
    const { error } = await this.db.from("google_oauth_states").insert(row);
    if (error) throw new Error(`createState: ${error.message}`);
  }

  async findStateByHash(stateHash: string): Promise<OAuthStateRow | null> {
    const { data, error } = await this.db
      .from("google_oauth_states")
      .select("id, company_id, app_user_id, return_to, expires_at, used_at")
      .eq("state_hash", stateHash)
      .maybeSingle();
    if (error) throw new Error(`findStateByHash: ${error.message}`);
    return (data as OAuthStateRow | null) ?? null;
  }

  async markStateUsed(id: string): Promise<void> {
    const { error } = await this.db
      .from("google_oauth_states")
      .update({ used_at: new Date().toISOString() })
      .eq("id", id);
    if (error) throw new Error(`markStateUsed: ${error.message}`);
  }

  async findOwnerProfile(
    authId: string,
  ): Promise<{ id: string; company_id: string } | null> {
    const { data, error } = await this.db
      .from("app_users")
      .select("id, company_id")
      .eq("auth_id", authId)
      .eq("role", "owner")
      .eq("active", true);
    if (error) throw new Error(`findOwnerProfile: ${error.message}`);
    const rows = (data ?? []) as Array<{ id: string; company_id: string }>;
    if (rows.length === 0) return null;
    if (rows.length === 1) return rows[0];
    // Várias empresas: a preferência de empresa ativa manda (042/075).
    const { data: pref } = await this.db
      .from("user_active_company")
      .select("company_id")
      .eq("auth_id", authId)
      .maybeSingle();
    const prefCompany = (pref as { company_id?: string } | null)?.company_id;
    return rows.find((r) => r.company_id === prefCompany) ?? rows[0];
  }

  async findActiveLink(companyId: string): Promise<LinkRow | null> {
    const { data, error } = await this.db
      .from("google_calendar_links")
      .select(
        "id, company_id, app_user_id, google_account_email, calendar_id, calendar_label, connected_at, revoked_at, last_import_at",
      )
      .eq("company_id", companyId)
      .is("revoked_at", null)
      .order("connected_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(`findActiveLink: ${error.message}`);
    const rows = (data ?? []) as LinkRow[];
    return rows[0] ?? null;
  }

  async insertLink(row: {
    company_id: string;
    app_user_id: string | null;
    google_account_email: string | null;
  }): Promise<LinkRow> {
    const { data, error } = await this.db
      .from("google_calendar_links")
      .insert(row)
      .select(
        "id, company_id, app_user_id, google_account_email, calendar_id, calendar_label, connected_at, revoked_at, last_import_at",
      )
      .single();
    if (error) throw new Error(`insertLink: ${error.message}`);
    return data as LinkRow;
  }

  async updateLink(
    id: string,
    patch: Partial<{
      google_account_email: string | null;
      calendar_id: string | null;
      calendar_label: string | null;
      revoked_at: string | null;
      connected_at: string;
    }>,
  ): Promise<void> {
    const { error } = await this.db
      .from("google_calendar_links")
      .update(patch)
      .eq("id", id);
    if (error) throw new Error(`updateLink: ${error.message}`);
  }

  async getTokens(linkId: string): Promise<TokenRow | null> {
    const { data, error } = await this.db
      .from("google_calendar_tokens")
      .select(
        "link_id, refresh_token, access_token, access_token_expires_at, granted_scopes",
      )
      .eq("link_id", linkId)
      .maybeSingle();
    if (error) throw new Error(`getTokens: ${error.message}`);
    return (data as TokenRow | null) ?? null;
  }

  async upsertTokens(row: TokenRow): Promise<void> {
    const { error } = await this.db
      .from("google_calendar_tokens")
      .upsert({ ...row, updated_at: new Date().toISOString() });
    if (error) throw new Error(`upsertTokens: ${error.message}`);
  }

  async deleteTokens(linkId: string): Promise<void> {
    const { error } = await this.db
      .from("google_calendar_tokens")
      .delete()
      .eq("link_id", linkId);
    if (error) throw new Error(`deleteTokens: ${error.message}`);
  }

  // ---- LM-193 escopo completo (078): escrita visitas → Google ----

  async getVisitForSync(visitId: string): Promise<VisitForSync | null> {
    const { data, error } = await this.db
      .from("visits")
      .select(
        "id, company_id, status, date, start_time, " +
          "clients(name, address), services(name, duration_minutes), companies(timezone)",
      )
      .eq("id", visitId)
      .maybeSingle();
    if (error) throw new Error(`getVisitForSync: ${error.message}`);
    if (!data) return null;
    // deno-lint-ignore no-explicit-any
    const v = data as any;
    return {
      id: v.id,
      company_id: v.company_id,
      status: v.status,
      date: v.date ?? null,
      start_time: v.start_time ?? null,
      client_name: v.clients?.name ?? null,
      client_address: v.clients?.address ?? null,
      service_name: v.services?.name ?? null,
      duration_minutes: v.services?.duration_minutes ?? null,
      company_timezone: v.companies?.timezone ?? "America/New_York",
    };
  }

  async getEventMap(visitId: string): Promise<EventMapRow | null> {
    const { data, error } = await this.db
      .from("google_event_map")
      .select(
        "id, company_id, link_id, visit_id, google_event_id, google_calendar_id, sync_status, pushed_hash, google_updated_at, external_edit_at, attempts, last_error, next_retry_at, last_synced_at, created_at, updated_at",
      )
      .eq("visit_id", visitId)
      .maybeSingle();
    if (error) throw new Error(`getEventMap: ${error.message}`);
    return (data as EventMapRow | null) ?? null;
  }

  async upsertEventMap(row: EventMapUpsert): Promise<EventMapRow> {
    const { id, ...rest } = row;
    const payload = {
      ...rest,
      ...(id ? { id } : {}),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await this.db
      .from("google_event_map")
      .upsert(payload, { onConflict: "visit_id" })
      .select(
        "id, company_id, link_id, visit_id, google_event_id, google_calendar_id, sync_status, pushed_hash, google_updated_at, external_edit_at, attempts, last_error, next_retry_at, last_synced_at, created_at, updated_at",
      )
      .single();
    if (error) throw new Error(`upsertEventMap: ${error.message}`);
    return data as EventMapRow;
  }

  async listDueEventMaps(
    companyId: string,
    nowIso: string,
    limit: number,
  ): Promise<EventMapRow[]> {
    const { data, error } = await this.db
      .from("google_event_map")
      .select(
        "id, company_id, link_id, visit_id, google_event_id, google_calendar_id, sync_status, pushed_hash, google_updated_at, external_edit_at, attempts, last_error, next_retry_at, last_synced_at, created_at, updated_at",
      )
      .eq("company_id", companyId)
      .in("sync_status", ["pending", "error"])
      .or(`next_retry_at.is.null,next_retry_at.lte.${nowIso}`)
      .order("next_retry_at", { ascending: true })
      .limit(limit);
    if (error) throw new Error(`listDueEventMaps: ${error.message}`);
    return (data ?? []) as EventMapRow[];
  }

  async findImportedGoogleEventId(visitId: string): Promise<string | null> {
    const { data, error } = await this.db
      .from("google_event_decisions")
      .select("google_event_id")
      .eq("visit_id", visitId)
      .eq("decision", "imported")
      .limit(1);
    if (error) throw new Error(`findImportedGoogleEventId: ${error.message}`);
    const rows = (data ?? []) as Array<{ google_event_id: string }>;
    return rows[0]?.google_event_id ?? null;
  }
}

// ---------------------------------------------------------------------
// [bundle] google-calendar/index.ts
// ---------------------------------------------------------------------

// =====================================================================
// MALYZ — Edge Function `google-calendar` (LM-193/LM-202)
//
// Porta de entrada do APP (usuário autenticado, JWT obrigatório —
// deploy padrão com verify_jwt). Ações (POST {action: ...}):
//   start        → cria o state anti-CSRF e devolve a URL oficial de
//                  consentimento do Google (o app só abre a URL).
//   status       → {configured, connected, email, calendar_id, ...}
//                  — NUNCA devolve token nenhum.
//   access_token → access token vigente (renova com o refresh_token
//                  em custódia quando preciso). É o que alimenta o
//                  GoogleAccessTokenProvider do app para importar.
//                  O refresh_token NUNCA sai do servidor.
//   disconnect   → revoga o grant no Google (melhor esforço), apaga
//                  os tokens do cofre e marca o vínculo revogado.
//   busy         → leitura de conflito (freeBusy) no calendário
//                  escolhido, com o token em custódia.
//   sync_visit   → (LM-193 ESCOPO COMPLETO, 04/12/2026) empurra UMA
//                  visita para o Google: cria o evento ao confirmar,
//                  atualiza ao remarcar, apaga ao cancelar. Corpo:
//                  {action:'sync_visit', visit_id}. Idempotente —
//                  reprocessar não duplica (google_sync.ts, R5).
//   sync_pending → drena a FILA de retry do mapa (linhas
//                  pending/error vencidas) da empresa.
//
// Segredos: os mesmos da google-oauth-callback (GOOGLE_CLIENT_ID /
// GOOGLE_CLIENT_SECRET). Sem eles: {ok:false, error:'not_configured'}
// (status responde configured:false) — a tela mostra o estado
// honesto, nunca finge conexão.
// =====================================================================

Deno.serve(async (req: Request) => {
  // Só usuário autenticado do MALYZ usa esta porta (o app invoca com
  // o JWT da sessão; a anon key sozinha não basta) — mesmo padrão da
  // send-email.
  const authHeader = req.headers.get("Authorization") ?? "";
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: authHeader } } },
  );
  const { data: userData } = await supabase.auth.getUser();
  const authUserId = userData?.user?.id ?? null;

  const deps = {
    env: (name: string) => Deno.env.get(name),
    fetchFn: fetch,
    db: new SupabaseGoogleDb(),
  };

  // Roteamento: as ações de ESCRITA (sync_*) moram em google_sync.ts;
  // o restante (OAuth/custódia/leitura) em google_oauth.ts. Espiamos
  // a ação num clone — o corpo original segue intacto para o handler.
  let action: string | null = null;
  if (req.method === "POST") {
    try {
      const peek = (await req.clone().json()) as Record<string, unknown>;
      action = typeof peek["action"] === "string" ? peek["action"] : null;
    } catch {
      action = null; // corpo inválido: o handler responde invalid_json
    }
  }
  if (action === "sync_visit" || action === "sync_pending") {
    return handleSyncAction(req, deps, authUserId);
  }
  return handleCalendarAction(req, deps, authUserId);
});
