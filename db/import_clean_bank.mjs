#!/usr/bin/env node
/**
 * Clean Question Bank & Official Exam Publisher for Prep404 Core v2 (Self-Hosted PostgreSQL 18 ONLY).
 *
 * Modes:
 *   node db/import_clean_bank.mjs export <sourceDir> <outJsonlGz>
 *   node db/import_clean_bank.mjs import <inJsonlGz>
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import pg from 'pg';

const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000001';
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const BN_KEY_MAP = { 'ক': 'A', 'খ': 'B', 'গ': 'C', 'ঘ': 'D', 'ঙ': 'E', 'চ': 'F' };
const VALID_UNIS = new Set(['AIUB', 'AUST', 'BRACU', 'EWU', 'IUB', 'NSU', 'UAP', 'UIU', 'BUET', 'DU']);

const norm = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

function contentHashBuf(stem, opts) {
  return crypto
    .createHash('sha256')
    .update(`${norm(stem)}\u0000${opts.map((o) => norm(o.body)).join('\u0000')}`)
    .digest();
}

function deterministicUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function isBadText(s) {
  if (!s || s.length < 5) return true;
  if (s.includes('\uFFFD')) return true;
  if (/Cover \/ Introductory material|السؤال/i.test(s)) return true;
  return false;
}

function extractStrictMcqOptions(rawOpts, expKey, expText) {
  if (!rawOpts) return null;
  let ck = expKey !== undefined && expKey !== null
    ? String(expKey).trim().toUpperCase().replace(/^[(\[]|[)\].]$/g, '').trim()
    : null;
  if (ck && BN_KEY_MAP[ck]) ck = BN_KEY_MAP[ck];
  const ct = expText ? norm(expText) : null;

  const entries = Array.isArray(rawOpts)
    ? rawOpts.map((o, i) => [null, o, i])
    : Object.entries(rawOpts).map(([k, v], i) => [k, v, i]);

  const list = [];
  for (const [k, o, i] of entries) {
    if (o === null || o === undefined) continue;
    let key = k
      ? String(k).trim().toUpperCase()
      : (typeof o === 'object'
          ? String(o.key_original || o.key || o.label || o.option || o.id || LETTERS[i] || '').trim().toUpperCase()
          : LETTERS[i]);
    if (key.length > 3) key = LETTERS[i] || '';
    if (BN_KEY_MAP[key]) key = BN_KEY_MAP[key];

    let body = '';
    let isCorrect = false;
    if (typeof o === 'string' || typeof o === 'number') {
      body = String(o).trim();
      isCorrect = (ck && (key === ck || body.toUpperCase() === ck)) || (ct && norm(body) === ct);
    } else if (typeof o === 'object') {
      const te = String(o.text_en ?? '').trim();
      const tb = String(o.text_bn ?? '').trim();
      body = String(o.text || (te && tb && te !== tb ? `${tb} (${te})` : (tb || te || o.value || o.label_text || ''))).trim();
      isCorrect = o.is_correct === true || o.isCorrect === true
        || (ck && key === ck)
        || (ct && (norm(body) === ct || (te && norm(te) === ct) || (tb && norm(tb) === ct)));
    }
    if (!body || body.length > 1950 || body.includes('\uFFFD')) continue;
    list.push({ body, isCorrect: Boolean(isCorrect) });
  }

  if (list.length < 2 || list.length > 6) return null;
  if (new Set(list.map((x) => norm(x.body))).size !== list.length) return null;

  let corrCount = list.filter((x) => x.isCorrect).length;
  if (corrCount === 0 && ck && /^[1-6]$/.test(ck)) {
    const idx = Number.parseInt(ck, 10) - 1;
    if (list[idx]) {
      list[idx].isCorrect = true;
      corrCount = 1;
    }
  }
  // STRICT: never guess Option A when answer key is missing or ambiguous
  if (corrCount !== 1) return null;
  return list;
}

function classify(rawSubject, rawTopic, stem, filePath) {
  const s = `${rawSubject || ''} ${rawTopic || ''} ${filePath || ''}`.toLowerCase();
  const st = `${stem || ''} ${rawTopic || ''}`.toLowerCase();

  if (s.includes('biology') || s.includes('জীববিজ্ঞান') || s.includes('botany') || s.includes('zoology')) {
    if (/(কোষ|cell|মাইটোসিস|মিয়াসিস|mitosis|meiosis|রাইবোসোম|মাইটোকন্ড্রিয়া|নিউক্লিয়াস|ক্রোমোজোম|chromosome|প্লাস্টিড)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'cell_biology' };
    }
    if (/(জিন|gene|dna|rna|genetics|বংশগতি|মেন্ডেল|mendel|মিউটেশন|mutation|হিমোফিলিয়া|বর্ণান্ধ|জিনোম)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'genetics' };
    }
    if (/(উদ্ভিদ|plant|সালোকসংশ্লেষণ|photosynthesis|প্রস্বেদন|শৈবাল|ছত্রাক|মস|ফার্ন|ফুল|ফল|বীজ|টিস্যু)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'botany' };
    }
    return { subjectCode: 'biology', topicCode: 'human_physiology' };
  }

  if (s.includes('chemistry') || s.includes('রসায়ন')) {
    if (/(জৈব|organic|অ্যালকেন|অ্যালকিন|অ্যালকাইন|বেনজিন|benzene|অ্যালকোহল|অ্যালডিহাইড|কিটোন|অ্যামিন|পলিমার|হাইড্রোকার্বন|alkane|alkene|ester|phenol)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'organic_chemistry' };
    }
    if (/(জারণ|বিজারণ|redox|তড়িৎ|electro|অ্যানোড|ক্যাথোড|গ্যালভানিক|ফ্যারাডে|oxidation|reduction)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'redox_electrochem' };
    }
    if (/(পর্যায় সারণি|periodic|ইলেকট্রন বিন্যাস|orbital|অরবিটাল|সংকরায়ন|hybridization|বন্ধন|সমযোজী|আয়নিক|আইসোটোপ|প্রোটন|নিউট্রন|বোর|bohr|quantum|পরমাণু|atom)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'atomic_structure' };
    }
    return { subjectCode: 'chemistry', topicCode: 'chemical_equilibrium' };
  }

  if (s.includes('physics') || s.includes('পদার্থ') || s.includes('ishaq')) {
    if (/(প্রবাহী|সান্দ্রতা|পৃষ্ঠটান|স্থিতিস্থাপকতা|ইয়ং|পয়সন|বার্নৌলি|fluid|viscosity|surface tension|elasticity|modulus|density|pressure)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'fluids_and_matter' };
    }
    if (/(তাপ|heat|তাপমাত্রা|thermodynamics|এনট্রপি|entropy|কার্নো|carnot|রুদ্ধতাপীয়|সমোষ্ণ|তাপগতিবিদ্যা|পরমাণু|নিউক্লিয়|ফোটন|ইলেকট্রন|তেজস্ক্রিয়|অর্ধপরিবাহী|ডায়োড|ট্রানজিস্টর|quantum|relativity|photon|nuclear|radioactiv|semiconductor|diode|transistor|modern)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'modern_physics' };
    }
    if (/(তড়িৎ|বিদ্যুৎ|চৌম্বক|আলোক|রোধ|ধারক|কুলম্ব|ওহম|ভোল্ট|অ্যাম্পিয়ার|লরেন্জ|লেন্স|প্রতিসরণ|ব্যতিচার|অপবর্তন|electric|magnetic|circuit|current|voltage|capacitor|lens|optics|refraction|interference|diffraction)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'electricity' };
    }
    return { subjectCode: 'physics', topicCode: 'mechanics' };
  }

  if (s.includes('analytical') || s.includes('critical reasoning') || s.includes('iq') || s.includes('puzzle')) {
    if (/(puzzle|sequence|series|pattern|seating|ranking|direction)/.test(st)) {
      return { subjectCode: 'analytical', topicCode: 'analytical_puzzles' };
    }
    return { subjectCode: 'analytical', topicCode: 'critical_reasoning' };
  }

  if (s.includes('general knowledge') || s.includes('bangladesh affairs') || s.includes('international affairs') || s.includes('gk') || s.includes('ict')) {
    if (/(computer|binary|logic gate|html|sql|network|cpu|ram|ict|software|operating system)/.test(st)) {
      return { subjectCode: 'gk', topicCode: 'ict_fundamentals' };
    }
    if (/(bangladesh|dhaka|liberation|1971|padma|constitution|bangabandhu|bdt)/.test(st)) {
      return { subjectCode: 'gk', topicCode: 'bangladesh_affairs' };
    }
    return { subjectCode: 'gk', topicCode: 'international_affairs' };
  }

  if (s.includes('math') || s.includes('গণিত') || s.includes('quantitative') || s.includes('acs') || s.includes('arithmetic') || s.includes('calculus')) {
    if (/(ম্যাট্রিক্স|নির্ণায়ক|matrix|matrices|determinant|eigen)/.test(st)) {
      return { subjectCode: 'higher_mathematics', topicCode: 'linear_algebra' };
    }
    if (/(ভেক্টর|vector|ডট গুণন|ক্রস গুণন|একক ভেক্টর|dot product|cross product|curl|divergence)/.test(st)) {
      return { subjectCode: 'higher_mathematics', topicCode: 'vectors' };
    }
    if (/(ক্যালকুলাস|calculus|অন্তরীকরণ|যোগজীকরণ|derivative|differentiation|integration|integral|লিমিট|limit|\blim\b|\\int|\\frac\{dy\}\{dx\})/.test(st)) {
      return { subjectCode: 'higher_mathematics', topicCode: 'calculus' };
    }
    if (/(বৃত্ত|সরলরেখা|স্থানাঙ্ক|ঢাল|পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|কণিক|parabola|ellipse|hyperbola)/.test(st) && (s.includes('higher') || s.includes('1st') || s.includes('2nd') || s.includes('acs') || s.includes('engineering'))) {
      return { subjectCode: 'higher_mathematics', topicCode: /(parabola|ellipse|hyperbola|পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|কণিক)/.test(st) ? 'conics' : 'coordinate_geometry' };
    }
    if (/(ত্রিকোণমিতি|trigonometry|\bsin\b|\bcos\b|\btan\b|\bcot\b|\bsec\b|\bcosec\b|\\sin|\\cos|\\tan)/.test(st)) {
      return { subjectCode: 'general_mathematics', topicCode: 'trigonometry' };
    }
    if (/(জ্যামিতি|geometry|বৃত্ত|circle|ত্রিভুজ|triangle|চতুর্ভুজ|ক্ষেত্রফল|আয়তন|ব্যাসার্ধ|polygon|angle|perimeter)/.test(st)) {
      return { subjectCode: 'general_mathematics', topicCode: 'geometry' };
    }
    if (/(সেট|সম্ভাব্যতা|probability|বিন্যাস|সমাবেশ|permutation|combination|dice|coin|card)/.test(st)) {
      return { subjectCode: 'general_mathematics', topicCode: 'sets_and_probability' };
    }
    if (/(শতকরা|percentage|লাভ|ক্ষতি|profit|loss|সুদ|interest|অনুপাত|ratio|গড়|average|ট্রেন|নৌকা|বয়স|ভগ্নাংশ)/.test(st)) {
      return { subjectCode: 'general_mathematics', topicCode: 'arithmetic' };
    }
    return { subjectCode: 'general_mathematics', topicCode: 'algebra' };
  }

  if (/(passage|comprehension|read the following|according to the author|main idea of the)/.test(st) || s.includes('sat/reading') || s.includes('sat_reading')) {
    return { subjectCode: 'english', topicCode: 'reading_comprehension' };
  }
  if (/(____|fill in the blank|cloze|appropriate word)/.test(st)) {
    return { subjectCode: 'english', topicCode: 'cloze_test' };
  }
  if (/(synonym|antonym|idiom|phrase|meaning of the word|closest in meaning|opposite in meaning)/.test(st)) {
    return { subjectCode: 'english', topicCode: 'vocabulary_idioms' };
  }
  return { subjectCode: 'english', topicCode: 'grammar_and_usage' };
}

function inferUni(filePath, rawUni) {
  const candidates = [];
  const tryMap = (u) => {
    if (!u) return;
    const up = String(u).toUpperCase().trim();
    if (up.includes('BRAC')) candidates.push('BRACU');
    else if (up.includes('NORTH SOUTH') || up === 'NSU') candidates.push('NSU');
    else if (up.includes('EAST WEST') || up === 'EWU') candidates.push('EWU');
    else if (up.includes('INDEPENDENT') || up === 'IUB' || up === 'LUB') candidates.push('IUB');
    else if (up.includes('AMERICAN INTERNATIONAL') || up === 'AIUB') candidates.push('AIUB');
    else if (up.includes('AHSANULLAH') || up === 'AUST') candidates.push('AUST');
    else if (up.includes('ASIA PACIFIC') || up === 'UAP') candidates.push('UAP');
    else if (up.includes('UNITED INTERNATIONAL') || up === 'UIU') candidates.push('UIU');
    else if (up.includes('BUET')) candidates.push('BUET');
    else if (up === 'DU' || up.includes('DHAKA UNIVERSITY')) candidates.push('DU');
    else if (VALID_UNIS.has(up)) candidates.push(up);
  };
  tryMap(rawUni);
  const f = (filePath || '').toLowerCase();
  if (f.includes('nsu')) candidates.push('NSU');
  if (f.includes('brac')) candidates.push('BRACU');
  if (f.includes('aiub')) candidates.push('AIUB');
  if (f.includes('aust')) candidates.push('AUST');
  if (f.includes('ewu')) candidates.push('EWU');
  if (f.includes('/iub/') || f.includes('iub_')) candidates.push('IUB');
  if (f.includes('/uiu/') || f.includes('uiu_')) candidates.push('UIU');
  if (f.includes('/uap/') || f.includes('uap_')) candidates.push('UAP');
  if (f.includes('buet')) candidates.push('BUET');
  return [...new Set(candidates)];
}

function normalizeDifficulty(raw) {
  const r = String(raw ?? '').toLowerCase();
  if (r === 'easy' || r === 'hard' || r === 'medium') return r;
  const n = Number(raw);
  if (Number.isFinite(n)) {
    if (n <= 1.0) return 'easy';
    if (n >= 2.0) return 'hard';
  }
  return 'medium';
}

function extractQuestions(data, initialCtx) {
  const results = [];
  function visit(node, ctx) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, ctx);
      return;
    }
    const hasStem = typeof node.stem_primary === 'string' || typeof node.stem === 'string'
      || typeof node.stem_en === 'string' || typeof node.stem_bn === 'string'
      || typeof node.question_text === 'string' || typeof node.question === 'string';
    const hasOpts = node.options !== undefined || node.choices !== undefined;
    if (hasStem && hasOpts) {
      results.push({ q: node, ctx });
      return;
    }
    const nextCtx = {
      ...ctx,
      subject: node.subject || node.subject_slug || node.subject_name || ctx.subject,
      topic: node.topic || node.topic_slug || node.chapter_name || node.chapter || node.section_title || node.section_name || ctx.topic,
      university: node.university || node.institution || node.short_name || node.source_info?.institution || ctx.university,
    };
    for (const [k, v] of Object.entries(node)) {
      if (k === 'provenance' || k === 'options' || k === 'source_pages' || k === 'pages_scanned') continue;
      if (v && typeof v === 'object') visit(v, nextCtx);
    }
  }
  visit(data, initialCtx);
  return results;
}

function walkJsonFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonFiles(p, out);
    else if (e.name.endsWith('.json') && !['pages.json', 'diagram_candidates.json', 'figure_questions_catalog.json', 'master_extracted_public_dataset.json'].includes(e.name)) {
      out.push(p);
    }
  }
  return out;
}

async function cmdExport(sourceDir, outFile) {
  const files = walkJsonFiles(sourceDir);
  const byHash = new Map();
  let scanned = 0;
  let rejected = 0;

  for (const file of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const relPath = path.relative(sourceDir, file).replace(/\\/g, '/');
    for (const { q, ctx } of extractQuestions(data, { filePath: relPath })) {
      const se = String(q.stem_en ?? '').trim();
      const sb = String(q.stem_bn ?? '').trim();
      const stem = String(
        q.stem_primary || (se && sb && se !== sb ? `${sb}\n${se}` : (sb || se)) || q.stem || q.question_text || q.question || '',
      ).trim();
      if (isBadText(stem) || stem.length > 9500) { rejected++; continue; }

      const opts = extractStrictMcqOptions(
        q.options || q.choices,
        q.correct_option ?? q.correct_answer ?? q.answer ?? q.correct ?? q.ans,
        q.correct_answer_text,
      );
      if (!opts) { rejected++; continue; }
      scanned++;

      const solBn = String(q.explanation_bn ?? '').trim();
      const solEn = String(q.explanation_en ?? '').trim();
      let explanation = String(
        q.solution_markdown || (solBn && solEn && solBn !== solEn ? `${solBn}\n\n${solEn}` : (solBn || solEn)) || q.explanation || q.solution || '',
      ).trim();
      if (!explanation || explanation.includes('Official verified answer key') || explanation.includes('\uFFFD')) {
        explanation = null;
      } else if (explanation.length > 19500) {
        explanation = explanation.slice(0, 19500);
      }

      const rawSubject = q.subject_slug || q.subject || ctx.subject || '';
      const rawTopic = `${q.topic_slug || ''} ${q.subtopic_slug || ''} ${q.topic || ''} ${ctx.topic || ''}`.trim();
      const { subjectCode, topicCode } = classify(rawSubject, rawTopic, stem, relPath);
      const provUni = Array.isArray(q.provenance) && q.provenance[0]?.university_code;
      const unis = inferUni(relPath, provUni || q.university || q.university_tag || q.institution || ctx.university);
      const difficulty = normalizeDifficulty(q.difficulty ?? q.difficulty_rating);
      const hashHex = contentHashBuf(stem, opts).toString('hex');

      const existing = byHash.get(hashHex);
      if (!existing) {
        byHash.set(hashHex, {
          id: deterministicUuid(hashHex),
          hashHex,
          subjectCode,
          topicCode,
          difficulty,
          stem,
          options: opts,
          explanation,
          unis,
        });
      } else {
        if (!existing.explanation && explanation) existing.explanation = explanation;
        for (const u of unis) if (!existing.unis.includes(u)) existing.unis.push(u);
      }
    }
  }

  const lines = [...byHash.values()].map((r) => JSON.stringify(r)).join('\n');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.from(lines, 'utf8')));
  console.log(JSON.stringify({ files: files.length, validMcqsScanned: scanned, rejected, uniqueCleanMcqs: byHash.size, outFile }, null, 2));
}

async function cmdImport(inFile) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL required');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const raw = zlib.gunzipSync(fs.readFileSync(inFile)).toString('utf8');
  const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  console.log(`Loaded ${rows.length} clean unique MCQs from ${inFile}`);

  const client = await pool.connect();
  try {
    const { rows: topicRows } = await client.query(
      `SELECT t.id, t.code, s.code AS subject_code
       FROM content.topics t
       JOIN content.chapters c ON c.id = t.chapter_id
       JOIN content.subjects s ON s.id = c.subject_id`,
    );
    const topicByPair = new Map();
    const fallbackTopicBySubject = new Map();
    for (const t of topicRows) {
      topicByPair.set(`${t.subject_code}:${t.code}`, Number(t.id));
      if (!fallbackTopicBySubject.has(t.subject_code)) fallbackTopicBySubject.set(t.subject_code, Number(t.id));
    }

    let inserted = 0;
    const CHUNK = 400;
    await client.query('BEGIN');
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const qIds = [], qStems = [], qExps = [], qTopics = [], qDiffs = [], qHashes = [];
      const optQids = [], optPos = [], optBody = [], optCorr = [];
      const qvQids = [], qvTopics = [], qvSubjs = [], qvDiffs = [], qvStems = [], qvOpts = [], qvCorr = [], qvExps = [];
      const srcQids = [], srcInsts = [];

      for (const r of slice) {
        const tid = topicByPair.get(`${r.subjectCode}:${r.topicCode}`) ?? fallbackTopicBySubject.get(r.subjectCode);
        if (!tid) continue;
        const corrIdx = r.options.findIndex((o) => o.isCorrect) + 1;
        if (corrIdx < 1) continue;

        qIds.push(r.id);
        qStems.push(r.stem);
        qExps.push(r.explanation ?? null);
        qTopics.push(tid);
        qDiffs.push(r.difficulty);
        qHashes.push(Buffer.from(r.hashHex, 'hex'));

        r.options.forEach((o, idx) => {
          optQids.push(r.id);
          optPos.push(idx + 1);
          optBody.push(o.body);
          optCorr.push(o.isCorrect);
        });

        qvQids.push(r.id);
        qvTopics.push(tid);
        qvSubjs.push(r.subjectCode);
        qvDiffs.push(r.difficulty);
        qvStems.push(r.stem);
        qvOpts.push(JSON.stringify(r.options.map((o, idx) => ({ pos: idx + 1, body: o.body }))));
        qvCorr.push(corrIdx);
        qvExps.push(r.explanation ?? null);

        for (const u of r.unis) {
          srcQids.push(r.id);
          srcInsts.push(u);
        }
      }

      if (!qIds.length) continue;

      const { rows: insertedRows } = await client.query(
        `INSERT INTO content.questions (id, kind, stem, explanation, topic_id, difficulty, status, content_hash, version, approved_version, created_by)
         SELECT x.id, 'mcq', x.stem, x.exp, x.tid, x.diff::content.difficulty, 'approved'::content.question_status, x.hash, 1, NULL, $7::uuid
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::int[], $5::text[], $6::bytea[]) AS x(id, stem, exp, tid, diff, hash)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [qIds, qStems, qExps, qTopics, qDiffs, qHashes, SYSTEM_ACTOR],
      );
      const keptSet = new Set(insertedRows.map((x) => x.id));
      inserted += keptSet.size;
      if (!keptSet.size) continue;

      const fOptQ = [], fOptP = [], fOptB = [], fOptC = [];
      for (let k = 0; k < optQids.length; k++) {
        if (!keptSet.has(optQids[k])) continue;
        fOptQ.push(optQids[k]); fOptP.push(optPos[k]); fOptB.push(optBody[k]); fOptC.push(optCorr[k]);
      }
      await client.query(
        `INSERT INTO content.question_options (question_id, position, body, is_correct)
         SELECT * FROM unnest($1::uuid[], $2::smallint[], $3::text[], $4::boolean[])
         ON CONFLICT DO NOTHING`,
        [fOptQ, fOptP, fOptB, fOptC],
      );

      const fQ = [], fT = [], fS = [], fD = [], fSt = [], fO = [], fCo = [], fEx = [];
      for (let k = 0; k < qvQids.length; k++) {
        if (!keptSet.has(qvQids[k])) continue;
        fQ.push(qvQids[k]); fT.push(qvTopics[k]); fS.push(qvSubjs[k]); fD.push(qvDiffs[k]);
        fSt.push(qvStems[k]); fO.push(qvOpts[k]); fCo.push(qvCorr[k]); fEx.push(qvExps[k]);
      }

      await client.query(
        `INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, approved_by)
         SELECT x.qid, 1, x.tid, x.sc, x.diff::content.difficulty, x.stem, x.opts::jsonb, x.corr, x.exp, $9::uuid
         FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::text[]) AS x(qid, tid, sc, diff, stem, opts, corr, exp)
         ON CONFLICT (question_id, version) DO NOTHING`,
        [fQ, fT, fS, fD, fSt, fO, fCo, fEx, SYSTEM_ACTOR],
      );

      await client.query(
        `UPDATE content.questions SET approved_version = 1 WHERE id = ANY($1::uuid[]) AND approved_version IS NULL`,
        [fQ],
      );

      await client.query(
        `INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, is_current)
         SELECT x.qid, 1, x.tid, x.sc, x.diff, x.stem, x.opts::jsonb, x.corr, x.exp, true
         FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::text[]) AS x(qid, tid, sc, diff, stem, opts, corr, exp)
         ON CONFLICT (question_id, version) DO NOTHING`,
        [fQ, fT, fS, fD, fSt, fO, fCo, fEx],
      );

      await client.query(
        `INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current)
         SELECT x.qid, 1, x.sc, x.diff, x.stem, x.opts::jsonb, x.corr, true
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::smallint[]) AS x(qid, sc, diff, stem, opts, corr)
         ON CONFLICT (question_id, version) DO NOTHING`,
        [fQ, fS, fD, fSt, fO, fCo],
      );

      const fSrcQ = [], fSrcI = [];
      for (let k = 0; k < srcQids.length; k++) {
        if (!keptSet.has(srcQids[k])) continue;
        fSrcQ.push(srcQids[k]); fSrcI.push(srcInsts[k]);
      }
      if (fSrcQ.length) {
        await client.query(
          `INSERT INTO content.question_sources (question_id, institution_code, exam_year)
           SELECT qid, inst, 0 FROM unnest($1::uuid[], $2::text[]) AS x(qid, inst)
           ON CONFLICT DO NOTHING`,
          [fSrcQ, fSrcI],
        );
      }
    }

    // Seed official published live & model exams across all 8 private universities + Daily Live
    const examDefs = [
      { slug: 'daily-live-private-uni-today', title: 'Daily Live Private University Sprint', category: 'daily_live', inst: null, unit: null, bp: 'daily-private-uni', durMin: 40, pub: true, offHours: -2, durHours: 14 },
      { slug: 'aiub-fst-fe-official-model-test', title: 'AIUB FST & FE Official Model Test', category: 'model_test', inst: 'AIUB', unit: 'FST', bp: 'aiub-fst-fe', durMin: 100, pub: true, offHours: -1, durHours: 720 },
      { slug: 'aust-engineering-official-model-test', title: 'AUST Engineering Official Model Test', category: 'model_test', inst: 'AUST', unit: 'FET', bp: 'aust-eng', durMin: 120, pub: true, offHours: -1, durHours: 720 },
      { slug: 'bracu-cse-eng-official-model-test', title: 'BRACU Engineering & Computing Official Model Test', category: 'model_test', inst: 'BRACU', unit: 'SDS', bp: 'bracu-cse-eng', durMin: 70, pub: true, offHours: -1, durHours: 720 },
      { slug: 'ewu-fse-official-model-test', title: 'EWU FSE Sciences & Engineering Official Model Test', category: 'model_test', inst: 'EWU', unit: 'FSE', bp: 'ewu-fse', durMin: 140, pub: true, offHours: -1, durHours: 720 },
      { slug: 'iub-sets-official-model-test', title: 'IUB SETS Engineering & Sciences Model Test', category: 'model_test', inst: 'IUB', unit: 'SETS', bp: 'iub-sets', durMin: 120, pub: true, offHours: -1, durHours: 720 },
      { slug: 'nsu-seps-official-model-test', title: 'NSU SEPS Centralized Official Model Test', category: 'model_test', inst: 'NSU', unit: 'SEPS', bp: 'nsu-unified', durMin: 110, pub: true, offHours: -1, durHours: 720 },
      { slug: 'uap-cse-official-model-test', title: 'UAP Engineering (CSE/EEE) Official Model Test', category: 'model_test', inst: 'UAP', unit: 'SOE', bp: 'uap-cse', durMin: 50, pub: true, offHours: -1, durHours: 720 },
      { slug: 'uiu-sose-official-model-test', title: 'UIU SoSE Engineering Official Model Test', category: 'model_test', inst: 'UIU', unit: 'SOSE', bp: 'uiu-sose', durMin: 80, pub: true, offHours: -1, durHours: 720 },
      { slug: 'bracu-bba-official-model-test', title: 'BRACU BBA & Humanities Official Model Test', category: 'uni_exam', inst: 'BRACU', unit: 'BBS', bp: 'bracu-bba', durMin: 55, pub: true, offHours: -1, durHours: 720 },
      { slug: 'nsu-sbe-official-model-test', title: 'NSU SBE Business & Economics Official Model Test', category: 'uni_exam', inst: 'NSU', unit: 'SBE', bp: 'nsu-sbe', durMin: 110, pub: true, offHours: -1, durHours: 720 },
      { slug: 'aiub-bba-official-model-test', title: 'AIUB BBA & CIS Official Model Test', category: 'uni_exam', inst: 'AIUB', unit: 'FBA', bp: 'aiub-bba', durMin: 60, pub: true, offHours: -1, durHours: 720 },
      { slug: 'ewu-fbe-official-model-test', title: 'EWU FBE Business & Economics Official Model Test', category: 'uni_exam', inst: 'EWU', unit: 'FBE', bp: 'ewu-fbe', durMin: 110, pub: true, offHours: -1, durHours: 720 },
      { slug: 'iub-sbe-official-model-test', title: 'IUB SBE Business & Liberal Arts Official Model Test', category: 'uni_exam', inst: 'IUB', unit: 'SBE', bp: 'iub-sbe', durMin: 90, pub: true, offHours: -1, durHours: 720 },
      { slug: 'uap-bba-official-model-test', title: 'UAP BBA Official Model Test', category: 'uni_exam', inst: 'UAP', unit: 'SOB', bp: 'uap-bba', durMin: 45, pub: true, offHours: -1, durHours: 720 },
      { slug: 'uiu-pharm-official-model-test', title: 'UIU Pharmacy & Life Sciences Official Model Test', category: 'uni_exam', inst: 'UIU', unit: 'SOLS', bp: 'uiu-pharm', durMin: 45, pub: true, offHours: -1, durHours: 720 },
    ];

    const nowMs = Date.now();
    for (const ex of examDefs) {
      const { rows: [bpRow] } = await client.query(
        `SELECT b.code, (SELECT json_agg(json_build_object('subjectCode', s.code, 'count', x.count) ORDER BY x.position)
           FROM content.blueprint_sections x JOIN content.subjects s ON s.id = x.subject_id WHERE x.blueprint_code = b.code) AS sections
         FROM content.blueprints b WHERE b.code = $1`,
        [ex.bp],
      );
      if (!bpRow?.sections) continue;
      const sections = typeof bpRow.sections === 'string' ? JSON.parse(bpRow.sections) : bpRow.sections;
      const itemCount = sections.reduce((sum, s) => sum + Number(s.count), 0);
      const opensAt = new Date(nowMs + ex.offHours * 3600_000).toISOString();
      const closesAt = new Date(nowMs + (ex.offHours + ex.durHours) * 3600_000).toISOString();
      const { rows: [existing] } = await client.query(
        `SELECT id FROM content.exams
         WHERE slug = $1
            OR (category_slug = $2 AND coalesce(institution_code, '') = coalesce($3, '')
                AND status IN ('scheduled', 'live')
                AND tstzrange(opens_at, closes_at, '[)') && tstzrange($4::timestamptz, $5::timestamptz, '[)'))
         LIMIT 1`,
        [ex.slug, ex.category, ex.inst, opensAt, closesAt],
      );
      if (existing) continue;
      const examId = deterministicUuid(`exam:${ex.slug}`);

      await client.query(
        `INSERT INTO content.exams (id, slug, title, category_slug, institution_code, unit_code, blueprint_code, published_sections,
           status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, shuffle_options, is_public, version, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'live',$9,$10,$11,1,0,true,$12,1,$13)
         ON CONFLICT (slug) DO NOTHING`,
        [examId, ex.slug, ex.title, ex.category, ex.inst, ex.unit, ex.bp, JSON.stringify(sections), opensAt, closesAt, ex.durMin * 60, ex.pub, SYSTEM_ACTOR],
      );

      const { rows: [catMeta] } = await client.query(`SELECT is_ranked, max_attempts FROM content.exam_categories WHERE slug = $1`, [ex.category]);
      await client.query(
        `INSERT INTO assessment.exam_versions (exam_id, version, marks_per_correct, negative_mark, item_count, dynamic)
         VALUES ($1, 1, 1, 0, $2, true) ON CONFLICT DO NOTHING`,
        [examId, itemCount],
      );
      await client.query(
        `INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, institution_code, blueprint_code,
           is_ranked, is_public, max_attempts, status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options, dynamic_sections)
         VALUES ($1,1,$2,$3,$4,$5,$6,$7,$8,$9,'live',$10,$11,$12,1,0,$13,true,$14::jsonb)
         ON CONFLICT (exam_id) DO NOTHING`,
        [examId, ex.slug, ex.title, ex.category, ex.inst, ex.bp, catMeta?.is_ranked ?? true, ex.pub, catMeta?.max_attempts ?? 3, opensAt, closesAt, ex.durMin * 60, itemCount, JSON.stringify(sections)],
      );
    }

    await client.query('COMMIT');
    console.log(JSON.stringify({ insertedNewMcqs: inserted, totalAttempted: rows.length, examsSeeded: examDefs.length }, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

const [, , mode, arg1, arg2] = process.argv;
if (mode === 'export' && arg1 && arg2) {
  await cmdExport(arg1, arg2);
} else if (mode === 'import' && arg1) {
  await cmdImport(arg1);
} else {
  console.error('Usage: import_clean_bank.mjs export <sourceDir> <out.jsonl.gz> | import <in.jsonl.gz>');
  process.exit(1);
}
