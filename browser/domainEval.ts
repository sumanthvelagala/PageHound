/**
 * Cross-domain retrieval eval — same bridge pipeline, different document types.
 *
 * Covers 4 domains outside the ML-paper training distribution:
 *   - Technical standards (JWT RFC 7519, OAuth 2.0 RFC 6749)
 *   - Finance / economics  (World Bank Annual Report 2024)
 *   - Medical / clinical   (WHO Dengue & Arboviral Guidelines 2024)
 *
 * Tests whether the 192/48 chunk + pool=200 config that beat the ML-paper
 * baseline (88.6%) generalises to other document styles and vocabulary.
 *
 * Run: cd browser && npx tsx domainEval.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname }       from 'node:path';
import { tmpdir }              from 'node:os';
import { fileURLToPath }       from 'node:url';

const HERE       = dirname(fileURLToPath(import.meta.url));
const DOMAINS_DIR = join(HERE, '../papers/domains');
const EVAL_KS    = [5, 10, 20] as const;

// ── Test cases [question, keyword, pdfId] ─────────────────────────────────────
//
// Questions are phrased naturally (not matching the keyword verbatim).
// Keywords are specific terms that must appear in a retrieved chunk.

const CASES: [string, string, string][] = [

  // ── RFC 7519 — JSON Web Token spec (30 pages, technical standards) ───────────
  // Vocabulary: short dense spec prose, defined terms, ABNF grammar, claim names
  ['What claim identifies when a JWT expires?',                             'exp',          'rfc7519_jwt.pdf'],
  ['What is the compact serialization format for JWTs?',                   'Base64url',    'rfc7519_jwt.pdf'],
  ['What claim identifies the principal that issued the token?',           'iss',          'rfc7519_jwt.pdf'],
  ['What claim records the time at which the JWT was issued?',             'iat',          'rfc7519_jwt.pdf'],
  ['What are the three parts that make up a compact JWT?',                 'payload',      'rfc7519_jwt.pdf'],
  ['What claim identifies the subject of the token?',                      'sub',          'rfc7519_jwt.pdf'],
  ['What numeric format does JWT use to represent dates and times?',       'NumericDate',  'rfc7519_jwt.pdf'],

  // ── RFC 6749 — OAuth 2.0 (76 pages, technical standards) ────────────────────
  // Vocabulary: spec language, protocol flows, HTTP verbs, error codes
  ['What are the four authorization grant types in OAuth 2.0?',            'authorization code', 'rfc6749_oauth2.pdf'],
  ['What parameter must clients use to prevent cross-site request forgery?','state',       'rfc6749_oauth2.pdf'],
  ['What is the purpose of the authorization endpoint?',                   'authorization', 'rfc6749_oauth2.pdf'],
  ['How does a client obtain an access token using a refresh token?',      'refresh token', 'rfc6749_oauth2.pdf'],
  ['What HTTP status code must the token endpoint return for invalid credentials?', '401', 'rfc6749_oauth2.pdf'],
  ['What scope value is used to request access to a protected resource?',  'scope',        'rfc6749_oauth2.pdf'],
  ['How must the authorization server authenticate confidential clients?', 'client secret','rfc6749_oauth2.pdf'],
  ['What is the maximum allowed length for bearer tokens?',               'bearer',        'rfc6749_oauth2.pdf'],

  // ── World Bank Annual Report 2024 (49 pages, finance/economics) ─────────────
  // Vocabulary: financial figures, institution names, development jargon, regions
  ['What is the total World Bank Group commitment amount in fiscal 2024?', '117',           'worldbank_2024_full.pdf'],
  ['What is the World Bank Group vision statement?',                       'poverty',       'worldbank_2024_full.pdf'],
  ['What does IBRD stand for?',                                            'Reconstruction','worldbank_2024_full.pdf'],
  ['What does IDA stand for?',                                             'Development Association', 'worldbank_2024_full.pdf'],
  ['Who is the President of the World Bank Group in this report?',         'Banga',         'worldbank_2024_full.pdf'],
  ['How many people did the World Bank help with improved schooling?',     '280',           'worldbank_2024_full.pdf'],
  ['How much renewable energy capacity did the World Bank enable access to?','gigawatt',    'worldbank_2024_full.pdf'],
  ['How many young people will become working-age adults in the next 10 years?', '1.2 billion', 'worldbank_2024_full.pdf'],

  // ── WHO Dengue & Arboviral Guidelines 2024 (125 pages, medical/clinical) ────
  // Vocabulary: clinical terms, drug names, diagnostic tests, WHO grades
  ['Which mosquito species is the primary vector for dengue fever?',       'Aedes',        'who_dengue_guidelines.pdf'],
  ['What are the warning signs that indicate progression to severe dengue?','abdominal',   'who_dengue_guidelines.pdf'],
  ['How many dengue serotypes are there?',                                  'four',         'who_dengue_guidelines.pdf'],
  ['What diagnostic test detects dengue NS1 antigen?',                     'NS1',          'who_dengue_guidelines.pdf'],
  ['What type of fluid is recommended for dengue resuscitation?',          'crystalloid',  'who_dengue_guidelines.pdf'],
  ['What is the first-line analgesic to avoid in dengue patients?',        'aspirin',      'who_dengue_guidelines.pdf'],
  ['How is dengue fever transmitted between humans and mosquitoes?',       'bite',         'who_dengue_guidelines.pdf'],
  ['What clinical phase follows the febrile phase of dengue?',             'critical',     'who_dengue_guidelines.pdf'],
];

const DOMAIN_MAP: Record<string, string> = {
  'rfc7519_jwt.pdf':         'Technical spec — JWT (RFC 7519)',
  'rfc6749_oauth2.pdf':      'Technical spec — OAuth 2.0 (RFC 6749)',
  'worldbank_2024_full.pdf': 'Finance — World Bank Annual Report 2024',
  'who_dengue_guidelines.pdf':'Medical — WHO Dengue Guidelines 2024',
};

const PDFS = [...new Set(CASES.map(([,, f]) => f))];

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'domain-eval-'));

  try {
    const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as
      { createHandlers: (dir: string, log?: (s: string) => void) => Promise<(tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>> };

    process.stdout.write('Initialising bridge handlers...');
    const dispatch = await createHandlers(tmpDir);
    console.log(' done\n');

    // Ingest all domain PDFs
    console.log('Ingesting domain PDFs:');
    for (const pdf of PDFS) {
      process.stdout.write(`  ${pdf}...`);
      const r = await dispatch('ingest_document', { path: join(DOMAINS_DIR, pdf) }, 'eval') as
        { numPages: number; passages: number };
      console.log(` ${r.numPages} pages, ${r.passages} passages`);
    }

    // ── eval ──────────────────────────────────────────────────────────────────
    type Hit = { rank: number; file: string; page: number; text: string };

    const domainHits: Record<string, Record<number, number>> = {};
    const domainTotal: Record<string, number> = {};

    for (const pdf of PDFS) {
      domainHits[pdf]  = {};
      domainTotal[pdf] = 0;
      for (const k of EVAL_KS) domainHits[pdf][k] = 0;
    }

    console.log('\n' + '-'.repeat(80));
    console.log(`${'#'.padEnd(4)} ${'@10'.padEnd(6)}  Question`);
    console.log('-'.repeat(80));

    for (let i = 0; i < CASES.length; i++) {
      const [question, keyword, pdfId] = CASES[i];
      const kw = keyword.toLowerCase();
      domainTotal[pdfId]++;

      for (const k of EVAL_KS) {
        const results = await dispatch('search_documents', { query: question, k }, 'eval') as Hit[];
        const hit = results.some(r => r.text.toLowerCase().includes(kw) && r.file === pdfId);
        domainHits[pdfId][k] += hit ? 1 : 0;

        if (k === 10) {
          const domain = Object.keys(DOMAIN_MAP).indexOf(pdfId);
          const tag = ['JWT', 'OAuth', 'WorldBank', 'WHO'][domain] ?? '';
          console.log(`${String(i + 1).padEnd(4)} ${(hit ? 'PASS' : 'FAIL').padEnd(6)}  [${tag}] ${question}`);
        }
      }
    }

    // ── summary ───────────────────────────────────────────────────────────────
    console.log('\n' + '='.repeat(80));

    let totalHits: Record<number, number> = {};
    for (const k of EVAL_KS) totalHits[k] = 0;
    const totalQ = CASES.length;

    for (const pdf of PDFS) {
      const label = DOMAIN_MAP[pdf] ?? pdf;
      const n = domainTotal[pdf];
      console.log(`\n── ${label} (n=${n})`);
      for (const k of EVAL_KS) {
        const h = domainHits[pdf][k];
        totalHits[k] += h;
        console.log(`  Recall@${k}  ${(h / n * 100).toFixed(1).padStart(5)}%  (${h}/${n})`);
      }
    }

    console.log(`\n── All domains combined (n=${totalQ})`);
    for (const k of EVAL_KS) {
      console.log(`  Recall@${k}  ${(totalHits[k] / totalQ * 100).toFixed(1).padStart(5)}%  (${totalHits[k]}/${totalQ})`);
    }

    console.log('\n' + '='.repeat(80));
    console.log('ML paper baseline (192/48, pool=200):  Recall@10 = 88.6%');
    console.log('Delta shows how well the config generalises beyond ML papers.\n');

  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
