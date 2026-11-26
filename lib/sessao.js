// lib/sessao.js — Sessão do navegador "mestre" (VPS 24h, logado na Doctoralia e na Codental).
// O mestre grava a sessão atual no MongoDB (banco padrão da MONGODB_URI), coleção `sessoes_navegador`:
//   { _id: "doctoralia", valido, token, cookie, atualizado_em }
//   { _id: "codental",   valido, cookie, cookies: [{name, value, domain}], atualizado_em }
// Este app NUNCA faz login: só lê essa sessão. Cache em memória de no máximo 2 min; 401/403 → relê do Mongo.

import { MongoClient } from 'mongodb';

export const AVISO_SESSAO_EXPIRADA = 'Sessão do navegador mestre expirou — relogar no VPS';
export const SISTEMAS = ['codental', 'doctoralia'];
const CACHE_MS = 2 * 60 * 1000;

let _client;
const _cache = {}; // sistema → { doc, at }

async function colecao() {
    if (!_client) {
        _client = new MongoClient(process.env.MONGODB_URI);
        await _client.connect();
    }
    return _client.db().collection('sessoes_navegador'); // db() sem nome = banco padrão da URI
}

export class SessaoExpiradaError extends Error {
    constructor(sistema, detalhe = '') {
        super(AVISO_SESSAO_EXPIRADA);
        this.name = 'SessaoExpiradaError';
        this.sistema = sistema;
        this.detalhe = detalhe;
        this.status = 503;
    }
}

/** Registra no log e devolve o erro padrão de sessão expirada (nunca tenta logar). */
export function sessaoExpirada(sistema, detalhe = '') {
    console.error(`🔒 [${sistema}] ${AVISO_SESSAO_EXPIRADA}${detalhe ? ` (${detalhe})` : ''}`);
    return new SessaoExpiradaError(sistema, detalhe);
}

/** Esquece o cache (use ao receber 401/403 para reler do Mongo). */
export function invalidarSessao(sistema) {
    if (sistema) delete _cache[sistema];
    else for (const k of Object.keys(_cache)) delete _cache[k];
}

/**
 * Sessão atual do sistema, lida do Mongo (cache ≤ 2 min).
 * @param {'codental'|'doctoralia'} sistema
 * @param {{ force?: boolean }} [opts] force = ignora o cache
 * @returns {Promise<{ token?: string, cookie: string, cookies?: Array, atualizado_em?: Date }>}
 */
export async function getSessao(sistema, { force = false } = {}) {
    if (!SISTEMAS.includes(sistema)) throw new Error(`Sistema inválido: ${sistema}`);
    const hit = _cache[sistema];
    if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.doc;

    const doc = await (await colecao()).findOne({ _id: sistema });
    if (!doc) throw sessaoExpirada(sistema, 'sem documento em sessoes_navegador');
    if (doc.valido === false) throw sessaoExpirada(sistema, 'valido: false');
    if (sistema === 'doctoralia' && !doc.token) throw sessaoExpirada(sistema, 'sem token');
    if (sistema === 'codental' && !doc.cookie) throw sessaoExpirada(sistema, 'sem cookie');

    const s = {
        token: doc.token ? String(doc.token).replace(/^bearer\s+/i, '') : undefined,
        cookie: doc.cookie || '',
        cookies: doc.cookies || undefined,
        atualizado_em: doc.atualizado_em || null,
    };
    _cache[sistema] = { doc: s, at: Date.now() };
    return s;
}
