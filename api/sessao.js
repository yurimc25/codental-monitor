// api/sessao.js — Entrega às extensões/apps a sessão do navegador mestre (eles não acessam o MongoDB direto).
//
// GET /api/sessao?sistema=codental|doctoralia     header X-Internal-Key
//   doctoralia → { ok, sistema, token, cookie, atualizado_em }        (usar: Authorization: bearer <token>)
//   codental   → { ok, sistema, cookie, cookies, atualizado_em }      (usar: header Cookie / cookies no navegador)
//   sessão inválida → 503 { ok:false, error: "Sessão do navegador mestre expirou — relogar no VPS" }
//
// Chave: env INTERNAL_KEY (obrigatória; sem ela o endpoint recusa tudo). Nunca colocar a chave neste repositório.

import crypto from 'crypto';
import { getSessao, SISTEMAS, AVISO_SESSAO_EXPIRADA } from '../lib/sessao.js';

export const config = { maxDuration: 10 };

function chaveOk(recebida) {
    const esperada = process.env.INTERNAL_KEY || '';
    const a = Buffer.from(String(recebida || '')), b = Buffer.from(esperada);
    return esperada.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'X-Internal-Key, Content-Type');
    if (req.method === 'OPTIONS') return res.status(204).end();
    res.setHeader('Cache-Control', 'no-store');

    if (req.method !== 'GET') return res.status(405).json({ ok: false, error: 'Use GET' });
    if (!chaveOk(req.headers['x-internal-key'])) return res.status(401).json({ ok: false, error: 'Não autorizado' });

    const sistema = String(req.query?.sistema || '').toLowerCase();
    if (!SISTEMAS.includes(sistema)) return res.status(400).json({ ok: false, error: 'sistema deve ser codental ou doctoralia' });

    try {
        // force=1: quem chama acabou de levar 401/403 → lê direto do Mongo, sem o cache de 2 min
        const s = await getSessao(sistema, { force: req.query?.force === '1' });
        return res.status(200).json(sistema === 'doctoralia'
            ? { ok: true, sistema, token: s.token, cookie: s.cookie, atualizado_em: s.atualizado_em }
            : { ok: true, sistema, cookie: s.cookie, cookies: s.cookies || [], atualizado_em: s.atualizado_em });
    } catch (err) {
        if (err.name === 'SessaoExpiradaError') return res.status(503).json({ ok: false, sistema, error: AVISO_SESSAO_EXPIRADA });
        console.error(`❌ /api/sessao (${sistema}):`, err.message);
        return res.status(500).json({ ok: false, sistema, error: 'Falha ao ler a sessão' });
    }
}
