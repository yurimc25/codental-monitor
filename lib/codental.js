// lib/codental.js — Codental: sessão do navegador mestre + uploads
// A sessão vem SEMPRE do navegador mestre (VPS), gravada no MongoDB em `sessoes_navegador` (_id "codental").
// Este app não faz login: sem sessão válida, avisa "Sessão do navegador mestre expirou — relogar no VPS".
import crypto from 'crypto';
import { getSessao, invalidarSessao, sessaoExpirada } from './sessao.js';

const APP_BASE   = process.env.CODENTAL_BASE_URL || 'https://app.codental.com.br';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const CSRF_MS = 2 * 60 * 1000;

// ─── CSRF DA SESSÃO DO MESTRE ─────────────────────────────────────────────────
// O mestre grava só o Cookie; o token CSRF (exigido nos POSTs do Rails) sai da meta csrf-token de uma página
// autenticada. Página que cai no /login (ou 401/403) = cookie não vale mais → null.
let _csrf = null; // { cookie, csrf, at }

async function csrfDaSessao(cookie, force = false) {
    if (!force && _csrf?.cookie === cookie && Date.now() - _csrf.at < CSRF_MS) return _csrf.csrf;
    const res = await fetch(`${APP_BASE}/patients`, {
        headers: { 'Cookie': cookie, 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml' },
        redirect: 'follow',
    });
    if (res.status === 401 || res.status === 403 || /\/(login|sign_in)\b/.test(res.url || '')) return null;
    if (!res.ok) throw new Error(`Codental HTTP ${res.status} ao abrir /patients`);
    const html = await res.text();
    const m = html.match(/name="csrf-token"[^>]+content="([^"]+)"/i) || html.match(/content="([^"]+)"[^>]+name="csrf-token"/i);
    if (!m) return null;
    _csrf = { cookie, csrf: m[1], at: Date.now() };
    return m[1];
}

/** { cookie, csrf } da sessão do mestre. Relê do Mongo uma vez se o cookie não abrir o Codental. */
export async function getSession({ force = false } = {}) {
    for (let i = 0; i < 2; i++) {
        const again = force || i > 0;
        const s = await getSessao('codental', { force: again });
        const csrf = await csrfDaSessao(s.cookie, again);
        if (csrf) return { cookie: s.cookie, csrf };
        invalidateSession();
    }
    throw sessaoExpirada('codental', 'o cookie salvo não abre o Codental (redireciona para o login)');
}

/** Compatível com os chamadores antigos (review.js / Sistema de Gestão). */
export async function loadMainSession() { return getSession(); }

export function invalidateSession() {
    invalidarSessao('codental');
    _csrf = null;
}

/**
 * fetch autenticado no Codental: `build(sessão)` monta o init (headers/body) com a sessão atual.
 * 401/403 → relê a sessão do Mongo e tenta de novo; se persistir, registra e lança o aviso de sessão expirada.
 */
export async function codentalFetch(url, build) {
    let res = await fetch(url, build(await getSession()));
    if (res.status === 401 || res.status === 403) {
        invalidateSession();
        res = await fetch(url, build(await getSession({ force: true })));
        if (res.status === 401 || res.status === 403) {
            throw sessaoExpirada('codental', `HTTP ${res.status} em ${new URL(url).pathname}`);
        }
    }
    return res;
}

// ─── HEADERS BASE ─────────────────────────────────────────────────────────────
function headers(s, extra = {}) {
    return {
        'Cookie': s.cookie,
        'X-CSRF-Token': s.csrf,
        'X-Requested-With': 'XMLHttpRequest',
        'Accept': 'application/json',
        'User-Agent': UA,
        ...extra,
    };
}

// ─── BUSCAR PACIENTES ─────────────────────────────────────────────────────────
export async function searchPatients(name, { strict = false } = {}) {
    const url = `${APP_BASE}/patients/search.json?query=${encodeURIComponent(name)}`;
    const res = await codentalFetch(url, s => ({ headers: headers(s) }));
    if (!res.ok) {
        console.warn(`⚠️ searchPatients ${res.status} para "${name}"`);
        // 422 aqui costuma indicar que a sessão não tem uma clínica selecionada
        // (cookie selected_establishment ausente/errado) — não é "sem resultados".
        if (strict) {
            const err = new Error(`searchPatients falhou com HTTP ${res.status}` +
                (res.status === 422 ? ' — provável falta do cookie selected_establishment (clínica não selecionada)' : ''));
            err.status = res.status;
            throw err;
        }
        return [];
    }
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.patients || data.data || []);
    list.forEach(p => { if (!p.name && p.fullName) p.name = p.fullName; });
    return list;
}

// ─── LISTAR UPLOADS DO PACIENTE ───────────────────────────────────────────────
export async function listUploads(patientId) {
    const res = await codentalFetch(`${APP_BASE}/patients/${patientId}/uploads.json`, s => ({ headers: headers(s) }));
    if (!res.ok) { console.warn(`⚠️ listUploads ${res.status} para paciente ${patientId}`); return []; }
    const data = await res.json();
    return Array.isArray(data) ? data : (data.uploads || data.data || []);
}

// ─── VERIFICAR DUPLICATA ──────────────────────────────────────────────────────
export async function isDuplicate(patientId, filename, buffer = null) {
    try {
        const uploads = await listUploads(patientId);
        if (!uploads.length) return false;
        const targetName = filename.toLowerCase();
        const targetSize = buffer ? buffer.length : null;
        const targetHash = buffer ? md5b64(buffer) : null;
        for (const u of uploads) {
            const existingName = (u.name || u.filename || u.file_name || '').toLowerCase();
            if (existingName === targetName) return true;
            if (targetHash && u.checksum && u.checksum === targetHash) return true;
            if (targetSize && u.byte_size && u.byte_size === targetSize) {
                if (targetName.split('.').pop() === existingName.split('.').pop()) return true;
            }
        }
        return false;
    } catch (err) {
        console.warn(`⚠️ Erro ao verificar duplicata: ${err.message}`);
        return false;
    }
}

// ─── UPLOAD (Rails Active Storage) ───────────────────────────────────────────
export async function uploadFile(patientId, buffer, filename, mimeType) {
    // Sessão do navegador mestre (Mongo, cache ≤ 2 min); 401/403 relê do Mongo
    const checksum = md5b64(buffer);

    // 1. Registrar blob no Active Storage
    const directRes = await codentalFetch(`${APP_BASE}/rails/active_storage/direct_uploads`, s => ({
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-CSRF-Token': s.csrf,
            'X-Requested-With': 'XMLHttpRequest',
            'Cookie': s.cookie,
            'Origin': APP_BASE,
            'Referer': `${APP_BASE}/patients/${patientId}/uploads`,
            'User-Agent': UA,
        },
        body: JSON.stringify({ blob: { filename, content_type: mimeType, byte_size: buffer.length, checksum } }),
    }));

    if (!directRes.ok) {
        const err = await directRes.text();
        if (directRes.status === 422) { invalidateSession(); }
        throw new Error(`direct_uploads falhou (${directRes.status}): ${err.slice(0, 200)}`);
    }

    const blob = await directRes.json();
    const { signed_id, direct_upload } = blob;
    console.log(`🔑 signed_id: ${signed_id?.slice(0,30)}... | direct_upload url: ${direct_upload?.url ? 'sim' : 'não'}`);

    // 2. Upload para S3
    if (direct_upload?.url) {
        const s3 = await fetch(direct_upload.url, {
            method: 'PUT',
            headers: direct_upload.headers || {},
            body: buffer,
        });
        if (!s3.ok) throw new Error(`S3 upload falhou: ${s3.status}`);
        console.log('☁️ Arquivo enviado para S3');
    }

    // 3. Associar ao prontuário
    const uploadUrl = `${APP_BASE}/patients/${patientId}/uploads`;
    console.log(`📤 POST ${uploadUrl}`);

    const uploadRes = await codentalFetch(uploadUrl, s => ({
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'X-CSRF-Token': s.csrf,
            'X-Requested-With': 'XMLHttpRequest',
            'Cookie': s.cookie,
            'Accept': 'text/vnd.turbo-stream.html, text/html, */*',
            'Origin': APP_BASE,
            'Referer': uploadUrl,
            'User-Agent': UA,
        },
        body: new URLSearchParams({
            'upload[name]': filename,
            'upload[file]': signed_id,
        }).toString(),
        redirect: 'follow',
    }));

    const ct = uploadRes.headers.get('content-type') || '';
    console.log(`📤 Upload response: HTTP ${uploadRes.status}, CT: ${ct.slice(0,50)}`);

    if (![200, 201, 302].includes(uploadRes.status)) {
        const body = await uploadRes.text().catch(()=>'');
        console.error(`❌ Upload falhou: HTTP ${uploadRes.status}`, body.slice(0, 200));
        throw new Error(`Criação do upload falhou: HTTP ${uploadRes.status}`);
    }

    const respBody = await uploadRes.text().catch(()=>'');
    const idMatch = respBody.match(/upload_(\d+)/) || respBody.match(/"id":(\d+)/);
    console.log(`✅ Upload concluído — paciente ${patientId}, arquivo: ${filename}`);
    return { signedId: signed_id, uploadId: idMatch?.[1] || null };
}

// ─── DELETAR UPLOAD ──────────────────────────────────────────────────────────
// O Codental usa Rails + Turbo: delete é POST com _method=delete no body
// Endpoint confirmado: POST /patients/:patientId/uploads/:uploadId
// Headers: X-CSRF-Token, X-Turbo-Request-Id, Accept: text/vnd.turbo-stream.html
export async function deleteUpload(patientId, uploadId) {
    const url = `${APP_BASE}/patients/${patientId}/uploads/${uploadId}`;

    const res = await codentalFetch(url, s => ({
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'Cookie': s.cookie,
            'X-CSRF-Token': s.csrf,
            'X-Requested-With': 'XMLHttpRequest',
            'X-Turbo-Request-Id': crypto.randomUUID(),
            'Accept': 'text/vnd.turbo-stream.html, text/html, application/xhtml+xml',
            'Origin': APP_BASE,
            'Referer': `${APP_BASE}/patients/${patientId}/uploads`,
            'User-Agent': UA,
        },
        body: new URLSearchParams({ '_method': 'delete', 'authenticity_token': s.csrf }).toString(),
    }));

    if (res.ok || res.status === 302 || res.status === 204) {
        console.log(`🗑 Upload ${uploadId} deletado (paciente ${patientId})`);
        return { ok: true, uploadId, patientId };
    }

    const errText = await res.text().catch(() => '');
    throw new Error(`Delete falhou (${res.status}): ${errText.slice(0, 150)}`);
}

// ─── LISTAR UPLOADS COM METADADOS COMPLETOS ───────────────────────────────────
// O /patients/:id/uploads.json quase nunca devolve JSON de verdade — o caminho
// que funciona (já comprovado no app CRM WhatsApp) é ler a página HTML
// /patients/:id/uploads com Accept: text/html (o Codental rejeita
// Accept: application/json aqui) e extrair a lista de dentro do HTML:
//   <li data-upload-id="4591194" ...>
//     <input data-url="{&quot;filename&quot;:&quot;foto.jpg&quot;,&quot;download&quot;:&quot;https://...&quot;}">
//     <img src="https://codental-static.com/?...">
//   </li>
const UPLOAD_MIME_BY_EXT = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime',
};

export async function listUploadsWithMeta(patientId) {
    // 1. Tenta JSON direto (raro, mas se vier é o caminho mais completo)
    try {
        const resJson = await codentalFetch(`${APP_BASE}/patients/${patientId}/uploads.json`, s => ({ headers: headers(s) }));
        const ct = resJson.headers.get('content-type') || '';
        if (resJson.ok && ct.includes('json')) {
            const data = await resJson.json();
            const raw = Array.isArray(data) ? data : (data.uploads || data.data || []);
            // Sem sessão/clínica válida p/ esse paciente o Codental devolve OUTRA
            // listagem em JSON (lista de pacientes, uploads recentes da clínica...).
            // Aceitar isso copiava arquivos de outros pacientes p/ todo mundo.
            const list = raw.filter(u => u && typeof u === 'object'
                && (u.filename || u.file_name || u.name)
                && (u.download_url || u.url || u.file_url || u.blob_url || u.file?.url)
                && (u.patient_id == null || String(u.patient_id) === String(patientId)));
            if (list.length && list.length === raw.length) {
                console.log(`📁 listUploads via JSON: ${list.length} item(ns)`);
                return list;
            }
            if (raw.length) console.warn(`⚠️ uploads.json do paciente ${patientId} não parece lista de arquivos dele (${raw.length} itens) — usando HTML`);
        }
    } catch (err) { if (err?.name === 'SessaoExpiradaError') throw err; /* segue pro HTML */ }

    // 2. Caminho principal: página HTML
    const url = `${APP_BASE}/patients/${patientId}/uploads`;
    const res = await codentalFetch(url, s => ({
        headers: {
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Cookie': s.cookie,
            'User-Agent': UA,
        },
    }));
    if (!res.ok) {
        console.warn(`⚠️ listUploads HTML ${res.status} para paciente ${patientId}`);
        return [];
    }

    const html = await res.text();
    const idMatches = [...html.matchAll(/data-upload-id="(\d+)"/g)];
    console.log(`📁 listUploads paciente ${patientId}: ${idMatches.length} upload(s) no HTML`);

    const uploads = [];
    for (let i = 0; i < idMatches.length; i++) {
        const uploadId = idMatches[i][1];
        const start = idMatches[i].index;
        const end = i + 1 < idMatches.length ? idMatches[i + 1].index : start + 4000;
        const block = html.slice(start, end);

        const dataUrlM = block.match(/data-url="(\{&quot;[^"]+\})"/);
        if (!dataUrlM) continue;

        let parsed;
        try {
            parsed = JSON.parse(
                dataUrlM[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
            );
        } catch (_) { continue; }

        const filename = parsed.filename || `arquivo_${uploadId}`;
        const downloadUrl = parsed.download || null;
        const imgM = block.match(/src="(https:\/\/codental-static\.com[^"]+)"/);
        const previewUrl = imgM ? imgM[1].replace(/&amp;/g, '&') : null;
        const ext = (filename.split('.').pop() || '').toLowerCase();

        uploads.push({
            id: uploadId,
            name: filename,
            url: downloadUrl || previewUrl,
            preview_url: previewUrl,
            download_url: downloadUrl,
            content_type: UPLOAD_MIME_BY_EXT[ext] || null,
        });
    }

    console.log(`📁 listUploads paciente ${patientId}: ${uploads.length} arquivo(s) com URL utilizável`);
    return uploads;
}

// ─── BAIXAR BINÁRIO DE UM UPLOAD JÁ EXISTENTE (cadastro duplicado do paciente) ──
// listUploadsWithMeta devolve download_url/url a partir do HTML do prontuário;
// aqui só falta baixar o binário com os cookies da sessão (mesmo esquema já
// usado no app CRM WhatsApp, inclusive o Referer, que o Codental exige).
export async function downloadUploadBinary(uploadItem) {
    const candidates = [
        uploadItem.download_url,
        uploadItem.url,
        uploadItem.preview_url,
        uploadItem.file_url,
        uploadItem.blob_url,
        uploadItem.file?.url,
        uploadItem.blob?.url,
        uploadItem.attachment?.url,
    ].filter(Boolean);

    const errors = [];
    for (const rawUrl of candidates) {
        try {
            const url = rawUrl.startsWith('http') ? rawUrl : `${APP_BASE}${rawUrl}`;
            const res = await codentalFetch(url, s => ({
                headers: {
                    'Cookie': s.cookie,
                    'User-Agent': UA,
                    'Referer': `${APP_BASE}/patients`,
                },
                redirect: 'follow',
            }));
            if (!res.ok) { errors.push(`HTTP ${res.status}`); continue; }
            const buffer = Buffer.from(await res.arrayBuffer());
            if (buffer.length > 0) return buffer;
            errors.push('corpo vazio');
        } catch (err) { if (err?.name === 'SessaoExpiradaError') throw err; errors.push(err.message); }
    }

    throw new Error(
        `Não foi possível baixar "${uploadItem.name || 'arquivo'}" (${candidates.length} URL(s) tentada(s): ${errors.join('; ')})`
    );
}

// ─── MD5 BASE64 ───────────────────────────────────────────────────────────────
function md5b64(buffer) {
    return crypto.createHash('md5').update(buffer).digest('base64');
}