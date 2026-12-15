#!/usr/bin/env node
/**
 * Complete Corpus Organizer, Sanitizer, Enrichment & Importer for Prep404 Core v2 (Self-Hosted PostgreSQL 18 ONLY).
 *
 * Usage:
 *   node db/import_clean_bank.mjs export-all <datasetsRootDir> <outJsonlGz>
 *   node db/import_clean_bank.mjs export <sourceDir> <outJsonlGz>
 *   node db/import_clean_bank.mjs import <inJsonlGz>
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import readline from 'node:readline';
import pg from 'pg';

const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000001';
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
const BN_KEY_MAP = { 'ক': 'A', 'খ': 'B', 'গ': 'C', 'ঘ': 'D', 'ঙ': 'E', 'চ': 'F' };
const VALID_UNIS = new Set([
  'AIUB', 'AUST', 'BRACU', 'EWU', 'IUB', 'NSU', 'UAP', 'UIU',
  'BUET', 'DU', 'JU', 'RU', 'CU', 'GST', 'CKRUET', 'IUT', 'MIST', 'BUTEX', 'IBA_DU',
]);

const norm = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const stripQNum = (s) => String(s ?? '').replace(/^(?:\d{1,3}|[০-৯]{1,3})\s*[.)]\s+/, '').trim();
const sanitizeText = (s) => String(s ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
  .replace(/\r\n?/g, '\n')
  .replace(/\uFFFD/g, '')
  .trim();

function contentHashBuf(stem, opts) {
  const cleanStem = norm(stripQNum(stem));
  const cleanOpts = (opts || []).map((o) => norm(o.body)).join('\u0000');
  return crypto.createHash('sha256').update(`${cleanStem}\u0000${cleanOpts}`).digest();
}

function deterministicUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function isBadText(s) {
  if (!s || s.length < 5) return true;
  if (/Cover \/ Introductory material|No questions present on this scan|السؤال/i.test(s)) return true;
  return false;
}

function parseAnsKeyLetter(raw) {
  if (raw === undefined || raw === null) return null;
  let ck = String(raw).trim().toUpperCase().replace(/^[(\[]|[)\].:]$/g, '').trim();
  if (BN_KEY_MAP[ck]) ck = BN_KEY_MAP[ck];
  if (/^[A-F]$/.test(ck) || /^[1-6]$/.test(ck)) return ck;
  return null;
}

function extractInlineAnswerFromText(text) {
  if (!text) return { cleaned: text, ansLetter: null };
  let cleaned = String(text);
  let ansLetter = null;
  const re = /(?:^|[\s|;])(?:Ans(?:wer)?\.?|উত্তর|সঠিক\s*উত্তর)\s*[:.\-]?\s*\(?([A-Fa-fক-ঘ])\)?\.?(?=\s|$|[|,;।])/i;
  const m = cleaned.match(re);
  if (m) {
    ansLetter = parseAnsKeyLetter(m[1]);
    cleaned = cleaned.replace(re, ' ').replace(/\s{2,}/g, ' ').trim();
  }
  return { cleaned, ansLetter };
}

function extractCheckmarkAnswer(rawStr, expExplanation) {
  // Check raw string like "(A) opt1 √ (B) opt2" or "[B] opt2 ✓"
  for (const src of [rawStr, expExplanation]) {
    if (!src) continue;
    const m = String(src).match(/[√✓]\s*[(\[]?([A-Fa-fক-ঘ])[)\].]?/u);
    if (m) return parseAnsKeyLetter(m[1]);
  }
  return null;
}

function extractAnsFromExplanation(exp) {
  if (!exp) return null;
  const m = String(exp).match(/(?:\*\*উত্তর[:\s*]*|\*\*Answer[:\s*]*|সঠিক\s*উত্তর\s*[:.\-]?|উত্তর\s*[:.\-]?|Correct\s*Answer\s*[:.\-]?|Ans(?:wer)?\.?\s*[:.\-]?)\s*\(?([A-Fa-fক-ঘ])\)?/i);
  return m ? parseAnsKeyLetter(m[1]) : null;
}

function splitMergedOptions(rawArr) {
  if (!Array.isArray(rawArr)) return rawArr;
  const expanded = [];
  for (const item of rawArr) {
    if (typeof item !== 'string') { expanded.push(item); continue; }
    const s = item.trim();
    // Split inline multiple choices like "A) Auxiliary verb B. Causative verb"
    const parts = s.split(/\s+(?=(?:[A-Fa-f]|[ক-ঘ])[).]\s+)/);
    for (const p of parts) {
      if (p.trim()) expanded.push(p.trim());
    }
  }
  return expanded;
}

function cleanOptionPrefix(body) {
  return String(body ?? '')
    .replace(/^[(\[]?(?:[A-Fa-f]|[ক-ঘ])[).:\]]\s+/u, '')
    .trim();
}

/**
 * Extracts clean MCQ options (preserving options even if answer key is missing — never guessing A).
 */
function parseMcqOptions(rawOpts, expKey, expText, expExplanation, rawStem = '') {
  if (!rawOpts || typeof rawOpts !== 'object') return { options: null, hasVerifiedKey: false };
  let ck = parseAnsKeyLetter(expKey);
  if (!ck && expExplanation) ck = extractAnsFromExplanation(expExplanation);
  if (!ck) ck = extractCheckmarkAnswer(rawStem, expExplanation);
  const ct = expText ? norm(cleanOptionPrefix(expText)) : null;

  const normalizedInput = Array.isArray(rawOpts) ? splitMergedOptions(rawOpts) : rawOpts;
  const entries = Array.isArray(normalizedInput)
    ? normalizedInput.map((o, i) => [null, o, i])
    : Object.entries(normalizedInput).map(([k, v], i) => [k, v, i]);

  const list = [];
  for (const [k, o, i] of entries) {
    if (o === null || o === undefined) continue;
    let key = k ? String(k).trim().toUpperCase() : '';
    let body = '';
    let isCorrect = false;

    if (typeof o === 'string' || typeof o === 'number') {
      const str = sanitizeText(o);
      const hasMark = /[√✓]/.test(str);
      const cleanRaw = str.replace(/[√✓]/g, '').trim();
      const leadMatch = cleanRaw.match(/^[(\[]?([A-Fa-fক-ঘ])[).:\]]\s+/u);
      if (!key) key = leadMatch ? (BN_KEY_MAP[leadMatch[1].toUpperCase()] || leadMatch[1].toUpperCase()) : (LETTERS[i] || '');
      const { cleaned, ansLetter } = extractInlineAnswerFromText(cleanOptionPrefix(cleanRaw));
      if (!ck && ansLetter) ck = ansLetter;
      if (hasMark) isCorrect = true;
      body = cleaned;
    } else if (typeof o === 'object') {
      key = key || String(o.key_original || o.key || o.label || o.option || o.id || LETTERS[i] || '').trim().toUpperCase();
      if (key.length > 3) key = LETTERS[i] || '';
      if (BN_KEY_MAP[key]) key = BN_KEY_MAP[key];
      const te = sanitizeText(o.text_en ?? '');
      const tb = sanitizeText(o.text_bn ?? '');
      const rawBody = sanitizeText(o.text || (te && tb && te !== tb ? `${tb} (${te})` : (tb || te || o.value || o.label_text || '')));
      const hasMark = /[√✓]/.test(rawBody);
      const { cleaned, ansLetter } = extractInlineAnswerFromText(cleanOptionPrefix(rawBody.replace(/[√✓]/g, '')));
      if (!ck && ansLetter) ck = ansLetter;
      if (hasMark) isCorrect = true;
      body = cleaned;
      isCorrect = isCorrect || o.is_correct === true || o.isCorrect === true;
    }

    if (key.length > 3) key = LETTERS[i] || '';
    if (BN_KEY_MAP[key]) key = BN_KEY_MAP[key];
    if (!body || body.length > 1950) continue;
    if (!isCorrect && ck && key === ck) isCorrect = true;
    if (!isCorrect && ct && norm(body) === ct) isCorrect = true;
    list.push({ body, isCorrect: Boolean(isCorrect) });
  }

  if (list.length < 2 || list.length > 6) return { options: null, hasVerifiedKey: false };
  if (new Set(list.map((x) => norm(x.body))).size !== list.length) return { options: null, hasVerifiedKey: false };

  let corrCount = list.filter((x) => x.isCorrect).length;
  if (corrCount === 0 && ck && /^[1-6]$/.test(ck)) {
    const idx = Number.parseInt(ck, 10) - 1;
    if (list[idx]) { list[idx].isCorrect = true; corrCount = 1; }
  }
  if (corrCount === 0 && ck && /^[A-F]$/.test(ck)) {
    const idx = LETTERS.indexOf(ck);
    if (list[idx]) { list[idx].isCorrect = true; corrCount = 1; }
  }
  return { options: list, hasVerifiedKey: corrCount === 1 };
}

function normalizeSubjectCode(raw) {
  const s = norm(raw);
  if (!s || s.includes('mixed')) return null;
  if (s.includes('higher_math') || s.includes('higher math') || s.includes('উচ্চতর গণিত')) return 'higher_mathematics';
  if (s.includes('general_math') || s.includes('quantitative') || s === 'math' || s.includes('গণিত')) return 'general_mathematics';
  if (s.includes('physics') || s.includes('পদার্থ')) return 'physics';
  if (s.includes('chem') || s.includes('রসায়ন')) return 'chemistry';
  if (s.includes('bio') || s.includes('জীববিজ্ঞান') || s.includes('botany') || s.includes('zoology')) return 'biology';
  if (s.includes('english') || s.includes('ইংরেজি') || s.includes('toefl')) return 'english';
  if (s.includes('bangla') || s.includes('বাংলা')) return 'bangla';
  if (s === 'ict' || s.includes('information & communication') || s.includes('তথ্য ও যোগাযোগ')) return 'ict';
  if (s.includes('analytical') || s.includes('reasoning') || s.includes('iq')) return 'analytical';
  if (s === 'gk' || s.includes('general knowledge') || s.includes('affairs')) return 'gk';
  return null;
}

function classifyFull(rawSubject, rawTopic, stem, filePath, bookTitle) {
  const meta = `${rawSubject || ''} ${rawTopic || ''} ${filePath || ''} ${bookTitle || ''}`.toLowerCase();
  const st = `${stem || ''} ${rawTopic || ''}`.toLowerCase();
  const explicit = normalizeSubjectCode(rawSubject);

  const isBio = explicit === 'biology' || (!explicit && /(biology|জীববিজ্ঞান|botany|zoology|উদ্ভিদ|প্রাণি|কোষ|মাইটোকন্ড্রিয়া|রক্ত|হৃৎপিণ্ড|সালোকসংশ্লেষণ|জিন|জীন|বংশগতি|ডিএনএ|শ্রেণিবিন্যাস|প্লাজমা|হিমোগ্লোবিন|হরমোন|এনজাইম|স্নায়ু|শৈবাল|ছত্রাক|ব্যাকটেরিয়া|ভাইরাস|ফুসফুস|বৃক্ক|যকৃত|chromosome|enzyme|hormone|photosynthesis)/.test(meta + ' ' + st));
  if (isBio) {
    if (/(ভাইরাস|ব্যাকটেরিয়া|ম্যালেরিয়া|virus|bacteria|microorg|অণুজীব|টিস্যু|শৈবাল|ছত্রাক|algae|fungi)/.test(st)) {
      return { subjectCode: 'biology', topicCode: /(ভাইরাস|ব্যাকটেরিয়া|ম্যালেরিয়া|virus|bacteria|অণুজীব)/.test(st) ? 'microorganisms' : 'plant_taxonomy_tissue' };
    }
    if (/(কোষ|cell|মাইটোসিস|মিয়াসিস|mitosis|meiosis|রাইবোসোম|মাইটোকন্ড্রিয়া|নিউক্লিয়াস|ক্রোমোজোম|প্লাস্টিড)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'cell_biology' };
    }
    if (/(জিন|জীন|gene|dna|rna|genetics|বংশগতি|মেন্ডেল|mendel|মিউটেশন|হিমোফিলিয়া|বর্ণান্ধ|বিবর্তন)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'genetics' };
    }
    if (/(হাইড্রা|ঘাসফড়িং|রুই|hydra|grasshopper|পর্ব|phylum|animal diversity|প্রাণির বিভিন্নতা)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'animal_diversity' };
    }
    if (/(পরিপাক|রক্ত|হৃৎপিণ্ড|শ্বসন|digestion|blood|heart|circulation|respiration|hemoglobin)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'digestion_circulation_respiration' };
    }
    if (/(উদ্ভিদ|plant|সালোকসংশ্লেষণ|photosynthesis|প্রস্বেদন|ফুল|ফল|বীজ|বায়োটেকনোলজি)/.test(st)) {
      return { subjectCode: 'biology', topicCode: 'botany' };
    }
    return { subjectCode: 'biology', topicCode: 'human_physiology' };
  }

  const isChem = explicit === 'chemistry' || (!explicit && /(chemistry|রসায়ন|মোল|মোলার|জৈব|বেনজিন|ইথাইন|ইথেন|মিথেন|অ্যালকোহল|জারণ|বিজারণ|পর্যায় সারণি|অরবিটাল|যোজ্যতা|মৌল|বিক্রিয়া|অম্ল|ক্ষার|ph|হাইড্রোকার্বন|acid|base|valence|orbital|reaction|compound|titration)/.test(meta + ' ' + st));
  if (isChem) {
    if (/(জৈব|organic|অ্যালকেন|অ্যালকিন|অ্যালকাইন|ইথাইন|ইথেন|মিথেন|বেনজিন|benzene|অ্যালকোহল|অ্যালডিহাইড|কিটোন|অ্যামিন|পলিমার|হাইড্রোকার্বন|alkane|alkene|ester|phenol|iupac|isomer)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: /(iupac|isomer|অ্যালকেন|অ্যালকিন|অ্যালকাইন|ইথাইন|ইথেন|মিথেন|বেনজিন|alkane|alkene|benzene)/.test(st) ? 'organic_hydrocarbons' : 'organic_chemistry' };
    }
    if (/(জারণ|বিজারণ|redox|তড়িৎ|electro|অ্যানোড|ক্যাথোড|গ্যালভানিক|ফ্যারাডে|nernst|oxidation|reduction)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'redox_electrochem' };
    }
    if (/(মোল|মোলারিটি|মোলার|টাইট্রেশন|mole|molarity|titration|stoichiom|শতকরা সংযুতি)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'quantitative_stoichiometry' };
    }
    if (/(পরিবেশ|বায়ুমণ্ডল|বয়েল|চার্লস|গ্যাস|bod|cod|এসিড বৃষ্টি|environmental|greenhouse)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'environmental_chemistry' };
    }
    if (/(দ্রাব্যতা|গুণফল|আয়ন শনাক্ত|solubility|ksp|লবণ|নিরাপদ ব্যবহার)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'qualitative_analysis' };
    }
    if (/(সংকরায়ন|hybridization|বন্ধন|সমযোজী|আয়নিক|পর্যায় সারণি|periodic|vsepr|তড়িৎ ঋণাত্মকতা|মৌল|যোজ্যতা)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'periodic_bonding' };
    }
    if (/(পরমাণু|অরবিটাল|কোয়ান্টাম|ইলেকট্রন বিন্যাস|আইসোটোপ|প্রোটন|নিউট্রন|বোর|bohr|quantum|atom|orbital)/.test(st)) {
      return { subjectCode: 'chemistry', topicCode: 'atomic_structure' };
    }
    return { subjectCode: 'chemistry', topicCode: 'chemical_equilibrium' };
  }

  const isPhys = explicit === 'physics' || (!explicit && /(physics|পদার্থ|ishaq|রোধ|ধারক|ভোল্ট|অ্যাম্পিয়ার|জুল|নিউটন|ওয়াট|তরঙ্গ|অপটিক্স|প্রতিসরণ|দর্পণ|লেন্স|তাপগতি|তাপ|মহাকর্ষ|অর্ধপরিবাহী|চৌম্বক|বিদ্যুৎ|তড়িৎ|বেগ|ত্বরণ|বল|কাজ|ক্ষমতা|mechanical equivalent|joule|newton|watt|ohm|force|velocity|acceleration|heat|entropy|wavelength|frequency|prism|capacitor|electric|magnetic|optics|kinematics)/.test(meta + ' ' + st));
  if (isPhys) {
    if (/(একক|মাত্রা|ত্রুটি|ভেক্টর|vector|scalar|ডট গুণন|ক্রস গুণন)/.test(st) && !/(অবস্থান ভেক্টর ক্যালকুলাস)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'measurement_units_vectors' };
    }
    if (/(প্রবাহী|সান্দ্রতা|পৃষ্ঠটান|স্থিতিস্থাপকতা|ইয়ং|পয়সন|বার্নৌলি|fluid|viscosity|surface tension|elasticity|modulus)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'fluids_and_matter' };
    }
    if (/(তরঙ্গ|শব্দ|দোলন|পর্যাবৃত্ত|আদর্শ গ্যাস|গ্যাসের গতিতত্ত্ব|wave|shm|pendulum|doppler|ideal gas|boyle|rms)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'waves_shm_gas' };
    }
    if (/(তাপগতি|তাপ|এনট্রপি|কার্নো|রুদ্ধতাপীয়|সমোষ্ণ|thermodynamics|heat|entropy|carnot|heat engine)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'thermodynamics' };
    }
    if (/(লেন্স|দর্পণ|প্রতিসরণ|বিচ্ছুরণ|ব্যতিচার|অপবর্তন|সমবর্তন|আলোক|আলো|বর্ণালি|রং এর|lens|mirror|optics|refraction|interference|diffraction|prism)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'optics' };
    }
    if (/(স্থির তড়িৎ|কুলম্ব|ধারক|ক্যাপাসিটর|electrostatic|coulomb|capacitor|gauss|electric field|potential)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'electrostatics_capacitors' };
    }
    if (/(অর্ধপরিবাহী|ডায়োড|ট্রানজিস্টর|গেট|semiconductor|diode|transistor|rectifier)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'semiconductors_electronics' };
    }
    if (/(তড়িৎ|বিদ্যুৎ|চৌম্বক|রোধ|ওহম|ভোল্ট|অ্যাম্পিয়ার|লরেন্জ|আবেশ|electric|magnetic|circuit|current|ohm|kirchhoff)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'electricity' };
    }
    if (/(আপেক্ষিক|ফোটন|নিউক্লিয়|তেজস্ক্রিয়|এক্স-রে|relativity|photon|nuclear|radioactiv|modern)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'modern_physics' };
    }
    if (/(বেগ|ত্বরণ|প্রাস|নিউটন|ঘূর্ণন|টর্ক|জড়তার ভ্রামক|kinematics|projectile|torque|newton)/.test(st)) {
      return { subjectCode: 'physics', topicCode: 'kinematics_dynamics' };
    }
    return { subjectCode: 'physics', topicCode: 'mechanics' };
  }

  const isHigherMath = explicit === 'higher_mathematics' || meta.includes('higher') || meta.includes('acs') || meta.includes('engineering') || meta.includes('উচ্চতর') || meta.includes('kuet') || meta.includes('buet') || meta.includes('ckruet')
    || /(ম্যাট্রিক্স|নির্ণায়ক|ক্যালকুলাস|অন্তরীকরণ|যোগজীকরণ|পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|স্পর্শক|জটিল সংখ্যা|\\int|\\frac\{|\\lim|matrix|determinant|eigen|differentiation|integration|parabola|ellipse|hyperbola|inverse.*f\(x\)|f\(x\)\s*=)/.test(st)
    || (/x\^\{?2\}?\s*\+\s*y\^\{?2\}?/.test(st) && /(বৃত্ত|circle|বিন্দুবৃত্ত|স্পর্শ|কেন্দ্র|ব্যাসার্ধ)/.test(st));
  if (isHigherMath) {
    if (/(ম্যাট্রিক্স|নির্ণায়ক|matrix|matrices|determinant)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'linear_algebra' };
    if (/(ভেক্টর|vector|ডট গুণন|ক্রস গুণন)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'vectors' };
    if (/(কণিক|পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|parabola|ellipse|hyperbola|উৎকেন্দ্রিকতা)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'conics' };
    if (/(অন্তরীকরণ|লিমিট|\blim\b|\\lim|derivative|differentiation|tangent|maxima|minima|\\frac\{dy\})/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'limits_differentiation' };
    if (/(যোগজীকরণ|integration|integral|\\int)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'calculus' };
    if (/(বৃত্ত|circle|স্পর্শ|বিন্দুবৃত্ত|ব্যাসার্ধ)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'circles_2d' };
    if (/(সরলরেখা|স্থানাঙ্ক|ঢাল|straight line|coordinate)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'coordinate_geometry' };
    if (/(জটিল|complex|omega|আর্গুমেন্ট|মডুলাস)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'complex_numbers' };
    if (/(বিন্যাস|সমাবেশ|permutation|combination)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'permutations_combinations' };
    if (/(বিপরীত ত্রিকোণমিতি|arcsin|arccos|arctan|\\sin\^\{-1\})/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'inverse_trigonometry' };
    if (/(স্থিতিবিদ্যা|statics|লব্ধি|প্রাস|গতিবিদ্যা)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'statics_dynamics' };
    if (/(সম্ভাবনা|সম্ভাব্যতা|probability|variance)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'hm_probability' };
    if (/(ত্রিকোণমিতি|\bsin|\bcos|\btan|\bsec|\bcosec|\bcot)/.test(st)) return { subjectCode: 'higher_mathematics', topicCode: 'hm_trigonometry' };
    return { subjectCode: 'higher_mathematics', topicCode: 'polynomials_complex' };
  }

  if (explicit === 'ict' || /(হেক্সাডেসিমেল|বাইনারি|অক্টাল|লজিক গেট|html|sql|ডেটাবেস|tcp|টপোলজি|কম্পাইলার|ইন্টারপ্রেটার)/.test(meta + ' ' + st)) {
    if (/(html|sql|c programming|প্রোগ্রাম|ডেটাবেস|ট্যাগ|array|loop)/.test(st)) return { subjectCode: 'ict', topicCode: 'ict_web_c_db' };
    if (/(বাইনারি|অক্টাল|হেক্সাডেসিমেল|বুলিয়ান|লজিক গেট|binary|octal|hex|nand|nor|xor|adder)/.test(st)) return { subjectCode: 'ict', topicCode: 'ict_number_logic' };
    return { subjectCode: 'ict', topicCode: 'ict_networking' };
  }

  if (explicit === 'bangla' || (/(সমাস|সন্ধি|কারক|প্রত্যয়|উপসর্গ|বাগধারা|বানান|তৎসম|তদ্ভব|সমার্থক|বিপরীত শব্দ|এক কথায় প্রকাশ|কথ্য প্রকাশ|চলিত|সাধু|ছন্দ|অলংকার|রবীন্দ্রনাথ|নজরুল|জীবনানন্দ|বঙ্কিম|শরৎচন্দ্র|অপরিচিতা|বিলাসী|লালসালু|সিরাজউদ্দৌলা)/.test(st))) {
    if (/(রবীন্দ্রনাথ|নজরুল|জীবনানন্দ|বঙ্কিম|শরৎচন্দ্র|অপরিচিতা|বিলাসী|লালসালু|সিরাজউদ্দৌলা|কবিতা|গল্প|উপন্যাস|নাটক|সহপাঠ)/.test(st)) return { subjectCode: 'bangla', topicCode: 'bangla_prose_poetry' };
    if (/(বাগধারা|বানান|সমার্থক|বিপরীত শব্দ|এক কথায়|কথ্য প্রকাশ)/.test(st)) return { subjectCode: 'bangla', topicCode: 'bangla_bagdhara_shuddhi' };
    return { subjectCode: 'bangla', topicCode: 'bangla_byakoron' };
  }

  if (explicit === 'analytical' || meta.includes('analytical') || meta.includes('critical reasoning') || /(assumption|weaken|strengthen|data sufficiency|seating|blood relation)/.test(st)) {
    if (/(puzzle|sequence|series|pattern|seating|ranking|direction|blood relation)/.test(st)) return { subjectCode: 'analytical', topicCode: 'analytical_puzzles' };
    return { subjectCode: 'analytical', topicCode: 'critical_reasoning' };
  }

  if (explicit === 'gk' || meta.includes('general knowledge') || meta.includes('affairs') || /(মুক্তিযুদ্ধ|বঙ্গবন্ধু|সংবিধান|সংসদ|জাতিসংঘ|ইউনেস্কো|মুদ্রা|রাজধানী|পদ্মা সেতু|সদর দপ্তর|নোবেল|নদী|সাগর|পর্বত|বৃহত্তম|ক্ষুদ্রতম|একাত্তর|bir|sector-|liberation|united nations|unesco|headquarters|saarc|asean|nato)/.test(st)) {
    if (/(মুক্তিযুদ্ধ|বঙ্গবন্ধু|সংবিধান|বাংলাদেশ|ঢাকা|পদ্মা|১৯৭১|1971|bangladesh|dhaka|bangabandhu|sector)/.test(st)) return { subjectCode: 'gk', topicCode: 'bangladesh_affairs' };
    return { subjectCode: 'gk', topicCode: 'international_affairs' };
  }

  if (explicit === 'general_mathematics' || meta.includes('math') || meta.includes('quantitative') || meta.includes('arithmetic')
    || /(শতকরা|লাভ|ক্ষতি|সুদ|অনুপাত|সমীকরণ|মূলদ্বয়|দ্বিঘাত|সর্বনিম্ন মান|সর্বোচ্চ মান|ত্রিভুজ|ক্ষেত্রফল|percentage|profit|loss|ratio|average|triangle|polygon|probability|quadratic|minimum value|maximum value|\bsin[a-z(\s]|\bcos[a-z(\s]|\btan[a-z(\s]|x\^2|x²|\blog\s)/.test(st)) {
    if (/(ত্রিকোণমিতি|trigonometry|\bsin|\bcos|\btan)/.test(st)) return { subjectCode: 'general_mathematics', topicCode: 'trigonometry' };
    if (/(জ্যামিতি|geometry|ত্রিভুজ|বৃত্ত|চতুর্ভুজ|ক্ষেত্রফল|আয়তন|triangle|circle|angle|polygon|perimeter|volume|area)/.test(st)) {
      return { subjectCode: 'general_mathematics', topicCode: /(area|volume|surface|আয়তন|ক্ষেত্রফল)/.test(st) ? 'mensuration_coordinate' : 'geometry' };
    }
    if (/(সেট|সম্ভাব্যতা|probability|set|venn|permutation|combination)/.test(st)) return { subjectCode: 'general_mathematics', topicCode: 'sets_and_probability' };
    if (/(শতকরা|লাভ|ক্ষতি|সুদ|অনুপাত|গড়|percentage|profit|loss|interest|ratio|average|speed|distance|work)/.test(st)) return { subjectCode: 'general_mathematics', topicCode: 'arithmetic' };
    return { subjectCode: 'general_mathematics', topicCode: 'algebra' };
  }

  // English granular classification (only fallback to English when NOT predominantly Bangla non-STEM prose/GK/Bangla)
  if (explicit !== 'english' && !meta.includes('english') && !meta.includes('toefl') && !meta.includes('sat')) {
    const bnChars = (stem.match(/[\u0980-\u09FF]/g) || []).length;
    const enWords = (stem.match(/[A-Za-z]{3,}/g) || []).length;
    if (bnChars > 20 && enWords < 4) {
      // Unclassified Bangla admission question (B/D unit or Agriculture): check B/D/literature vs GK
      if (/(দুনিয়া|বিশ্ব|দেশ|সাল|প্রথম|কে|কোনটি|কোথায়|কবে|সংস্থা|সচিব|জাতীয়)/.test(st)) {
        return { subjectCode: 'gk', topicCode: /(বাংলাদেশ|ঢাকা|জাতীয়)/.test(st) ? 'bangladesh_affairs' : 'international_affairs' };
      }
      return { subjectCode: 'bangla', topicCode: 'bangla_byakoron' };
    }
  }

  if (/(passage|comprehension|according to the author|main idea|the author implies)/.test(st) || meta.includes('reading')) return { subjectCode: 'english', topicCode: 'reading_comprehension' };
  if (/(____|fill in the blank|cloze|appropriate word)/.test(st)) return { subjectCode: 'english', topicCode: 'cloze_test' };
  if (/(essay|write a paragraph|composition|argumentative)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'essay_composition' };
  if (/(synonym|antonym|closest in meaning|opposite in meaning)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'vocabulary_idioms' };
  if (/(idiom|phrase|proverb)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'idioms_phrases_proverbs' };
  if (/(group verb|phrasal verb|spelling|correctly spelt|one word)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'group_verbs_spelling' };
  if (/(translation|অনুবাদ|analogy)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'translation_analogy' };
  if (/(preposition)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'prepositions' };
  if (/(conjunction|connector)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'conjunctions_connectors' };
  if (/(adjective|adverb|degree|comparative|superlative)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'adjective_adverb_degree' };
  if (/(noun|pronoun|article|determiner|gender|number)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'noun_pronoun_determiner' };
  if (/(voice|passive|narration|indirect speech|clause|simple|complex|compound)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'voice_narration_clauses' };
  if (/(tense|conditional|modal|subjunctive)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'tense_modals_conditionals' };
  if (/(error|correct sentence|choose the incorrect|toefl)/.test(meta + ' ' + st)) return { subjectCode: 'english', topicCode: 'error_detection_correction' };
  return { subjectCode: 'english', topicCode: 'grammar_and_usage' };
}

function inferUnis(filePath, rawUni) {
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

function normalizeKind(rawKind, hasOptions) {
  const k = String(rawKind ?? '').toLowerCase();
  if (k.includes('cloze')) return hasOptions ? 'cloze' : 'written';
  if (k.includes('drawing')) return 'drawing';
  if (k.includes('essay')) return 'written_essay';
  if (k.includes('analytical')) return 'written_analytical';
  if (k.includes('written_or_mcq')) return hasOptions ? 'mcq' : 'qa_concept';
  if (k.includes('written') && !hasOptions) return 'written';
  if (hasOptions) return 'mcq';
  return 'qa_concept';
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

function detectSeries(title, hierarchy = []) {
  const full = `${title} ${hierarchy.join(' ')}`.toLowerCase();
  if (full.includes('udvash') || full.includes('উদ্ভাস')) return 'UDVASH';
  if (full.includes('aspect') || full.includes('আসপেক্ট')) return 'Aspect';
  if (full.includes('english healer')) return 'English Healer';
  if (full.includes('joykoly') || full.includes('জয়কলি')) return 'Joykoly';
  if (full.includes('cliffs') || full.includes('toefl')) return 'Cliffs TOEFL';
  if (full.includes('acs')) return 'ACS';
  if (full.includes('medical circle')) return 'Medical Circle';
  if (full.includes('brac')) return 'BRACU Past/Model';
  if (full.includes('nctb') || full.includes('বোর্ড')) return 'NCTB / Board';
  return hierarchy[0]?.replace(/^\*/, '') || 'Prep404 Curated';
}

function parsePaper(raw) {
  const s = String(raw ?? '').toLowerCase();
  if (s.includes('1st') || s.includes('p-1') || s.includes('b-1') || s.includes('c-1') || s.includes('hm-1')) return 1;
  if (s.includes('2nd') || s.includes('p-2') || s.includes('b-2') || s.includes('c-2') || s.includes('hm-2')) return 2;
  return 0;
}

function extractQuestions(data, initialCtx) {
  const results = [];
  const stimuliMap = new Map();
  function indexStimuli(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) indexStimuli(x); return; }
    if (Array.isArray(node.stimuli)) {
      for (const s of node.stimuli) {
        if (s?.id && (s.passage_text || s.text || s.content || s.passage)) {
          stimuliMap.set(String(s.id), sanitizeText(s.passage_text || s.text || s.content || s.passage));
        }
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') indexStimuli(v);
  }
  indexStimuli(data);

  function visit(node, ctx) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visit(item, ctx); return; }
    const hasStem = typeof node.stem_primary === 'string' || typeof node.stem === 'string'
      || typeof node.stem_en === 'string' || typeof node.stem_bn === 'string'
      || typeof node.question_text === 'string' || typeof node.question === 'string';
    const hasMarker = node.options !== undefined || node.choices !== undefined || node.item_type !== undefined || node.question_type !== undefined;
    if (hasStem && hasMarker) {
      const stimText = (node.stimulus_id && stimuliMap.get(String(node.stimulus_id))) || node.passage_text || node.passage || ctx.passage || null;
      results.push({ q: node, ctx: { ...ctx, passage: stimText } });
      return;
    }

    const sb = typeof node.source_book === 'string' ? node.source_book : node.source_book?.title || node.source_book?.name;
    const passageHere = sanitizeText(node.passage_text || node.passage || node.reading_passage || node.stimulus_text || node.context || '');
    const nextCtx = {
      ...ctx,
      subject: node.subject || node.subject_slug || node.subject_name || ctx.subject,
      chapter: node.chapter_name || node.chapter || node.chapter_id || node.section_title || node.section_name || ctx.chapter,
      topic: node.topic || node.topic_slug || ctx.topic,
      university: node.university || node.institution || node.short_name || node.source_info?.institution || ctx.university,
      bookTitle: sb || node.project || node.book_title || ctx.bookTitle,
      passage: passageHere.length >= 30 ? passageHere : ctx.passage,
    };
    for (const [k, v] of Object.entries(node)) {
      if (['provenance', 'options', 'choices', 'source_pages', 'pages_scanned', 'exam_breakdown', 'stimuli'].includes(k)) continue;
      if (v && typeof v === 'object') visit(v, nextCtx);
    }
  }
  visit(data, initialCtx);
  return results;
}

function walkJsonFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonFiles(p, out);
    else if (e.name.endsWith('.json') && ![
      'pages.json', 'diagram_candidates.json', 'figure_questions_catalog.json',
      'master_extracted_public_dataset.json', 'batch_manifest.json', 'config.json', 'config.example.json',
    ].includes(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/** Reads broken multi-line JSONL safely without dropping the 2,037 multi-line records */
async function* readResilientJsonl(filePath) {
  if (!fs.existsSync(filePath)) return;
  const rl = readline.createInterface({ input: fs.createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  let buffer = '';
  for await (const line of rl) {
    if (!line.trim()) continue;
    if (!buffer) {
      try { yield JSON.parse(line); continue; } catch { buffer = line; }
    } else {
      buffer += '\\n' + line;
      try { yield JSON.parse(buffer); buffer = ''; } catch {
        // if a new JSON record started cleanly, discard broken fragment & retry new line
        if (line.trim().startsWith('{"id":')) {
          buffer = line;
          try { yield JSON.parse(buffer); buffer = ''; } catch {}
        }
      }
    }
  }
}

async function buildSftEnrichment(datasetsRoot) {
  const byId = new Map();
  const byStem = new Map();
  const sftDir = path.join(datasetsRoot, 'Books', 'ai_training_data', 'organized', 'training_ready_v4_verified');
  const legacyTrain = path.join(datasetsRoot, 'Books', 'ai_training_data', 'sft_train.jsonl');
  const sftFiles = [
    path.join(sftDir, 'sft_train_v4_verified.jsonl'),
    path.join(sftDir, 'sft_val_v4_verified.jsonl'),
    path.join(sftDir, 'sft_test_v4_verified.jsonl'),
    path.join(sftDir, 'sft_chembio_train.jsonl'),
    path.join(sftDir, 'sft_chembio_val.jsonl'),
    legacyTrain,
  ];
  for (const f of sftFiles) {
    if (!fs.existsSync(f)) continue;
    for await (const row of readResilientJsonl(f)) {
      const msgs = row.messages;
      if (!Array.isArray(msgs) || msgs.length < 3) continue;
      const userTxt = sanitizeText(msgs[1]?.content || '').replace(/^\[Track:[^\]]+\]\s*/i, '');
      const asstTxt = sanitizeText(msgs[2]?.content || '');
      if (!asstTxt || asstTxt.length < 4) continue;
      const ansLetter = extractAnsFromExplanation(asstTxt);
      const info = { ansLetter, explanation: asstTxt.slice(0, 19500) };
      if (row.id) byId.set(String(row.id), info);
      const firstLine = norm(stripQNum(userTxt.split('\n')[0]));
      if (firstLine.length >= 15 && !byStem.has(firstLine)) byStem.set(firstLine, info);
    }
  }
  return { byId, byStem };
}

async function collectBooksAndMarkdownAnswers(datasetsRoot) {
  const books = new Map(); // externalBookId -> book record
  const pageAnsIndex = new Map(); // bookId|normStemPrefix -> ansLetter
  const upsertBook = (b) => {
    const prev = books.get(b.externalBookId);
    if (!prev) books.set(b.externalBookId, b);
    else {
      if (!prev.subjectCode && b.subjectCode) prev.subjectCode = b.subjectCode;
      if (!prev.totalPages && b.totalPages) prev.totalPages = b.totalPages;
    }
  };

  // 1. Canonical books v1 (2,501 books)
  const cbRoot = path.join(datasetsRoot, 'Books', 'ai_training_data', 'canonical_books_v1');
  for (const f of walkJsonFiles(cbRoot)) {
    if (path.basename(f) === 'canonical_manifest.json') continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (!j?.book_id) continue;
    const extId = String(j.book_id);
    const title = sanitizeText(j.title || path.basename(f, '.json'));
    const hierarchy = Array.isArray(j.folder_hierarchy) ? j.folder_hierarchy.map(String) : [];
    const subjCode = normalizeSubjectCode(j.subject);
    upsertBook({
      id: deterministicUuid(`book:${extId}`),
      externalBookId: extId,
      slug: extId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 80),
      title,
      series: detectSeries(title, hierarchy),
      subjectCode: subjCode,
      paper: parsePaper(j.paper || title),
      examTrack: j.exam_track || 'Public_University',
      contentType: j.content_type || 'question_bank',
      language: 'bn_en',
      totalPages: Number(j.clean_pages_count || j.raw_total_pages || j.pages?.length || 0),
      sourceDataset: 'canonical_books_v1',
      folderHierarchy: hierarchy,
    });
    // Build inline answer index from page markdown (matches BUP/JU/etc. lines ending in "Ans.D" / "উত্তরঃ গ")
    for (const pg of (j.pages || [])) {
      const md = String(pg.clean_markdown || '');
      const re = /(?:\d{1,3}|[০-৯]{1,3})[.)]\s+([^\n]{12,160})[\s\S]{0,420}?(?:Ans(?:wer)?\.?|উত্তর|সঠিক\s*উত্তর)\s*[:.\-]?\s*\(?([A-Fa-fক-ঘ])\)?(?=\s|$|[|,;।])/gi;
      let m;
      while ((m = re.exec(md)) !== null) {
        const key = `${extId}|${norm(m[1]).slice(0, 70)}`;
        const letter = parseAnsKeyLetter(m[2]);
        if (letter && !pageAnsIndex.has(key)) pageAnsIndex.set(key, letter);
      }
    }
  }

  // 2. catalog_index.json books/sets (1,841 entries)
  const catIdxPath = path.join(datasetsRoot, 'Books', 'ai_training_data', 'categorized', 'catalog_index.json');
  if (fs.existsSync(catIdxPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(catIdxPath, 'utf8'));
      for (const b of (idx.books || [])) {
        if (!b?.book_id) continue;
        const extId = String(b.book_id);
        upsertBook({
          id: deterministicUuid(`book:${extId}`),
          externalBookId: extId,
          slug: extId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 80),
          title: sanitizeText(b.book_title || extId),
          series: detectSeries(b.book_title || extId, []),
          subjectCode: normalizeSubjectCode(b.subject),
          paper: parsePaper(b.paper || b.book_title),
          examTrack: b.exam_track || null,
          contentType: b.content_type || 'structured_question_bank',
          language: 'bn_en',
          totalPages: Number(b.question_count || 0),
          sourceDataset: b.source || 'catalog_index',
          folderHierarchy: [String(b.book_title || '')],
        });
      }
    } catch {}
  }

  return { books, pageAnsIndex, upsertBook };
}

async function cmdExportAll(datasetsRoot, outFile) {
  console.log('1/4 Building SFT verified answer/explanation enrichment index...');
  const sft = await buildSftEnrichment(datasetsRoot);
  console.log(`    SFT index ready: ${sft.byId.size} IDs, ${sft.byStem.size} stems.`);

  console.log('2/4 Scanning canonical books (2,501+) & inline page answer keys...');
  const { books, pageAnsIndex, upsertBook } = await collectBooksAndMarkdownAnswers(datasetsRoot);
  console.log(`    Books cataloged: ${books.size}, inline page answers indexed: ${pageAnsIndex.size}.`);

  const byHash = new Map();
  const counters = {
    rawScanned: 0, rejected: 0, duplicatesCollapsed: 0,
    sftAnswersFilled: 0, pageAnswersFilled: 0, sftExplanationsFilled: 0,
  };

  function addItem(raw) {
    counters.rawScanned++;
    let stem = sanitizeText(stripQNum(raw.stem));
    if (isBadText(stem) || stem.length > 9500) { counters.rejected++; return; }
    if (raw.passage && /^(?:fill in|complete|blank|which of the following|according to the|what does)/i.test(stem) && !stem.includes(raw.passage.slice(0, 40))) {
      stem = `${raw.passage.slice(0, 4000)}\n\n**Question:** ${stem}`;
    }

    let expKey = raw.ansKey;
    let explanation = sanitizeText(raw.explanation);
    if (!explanation || explanation.includes('Official verified answer key') || explanation.includes('No questions present')) explanation = null;

    // Enrichment step 1: SFT verified answers & explanations
    const sftHit = (raw.extId && sft.byId.get(raw.extId)) || sft.byStem.get(norm(stem.split('\n')[0]));
    if (sftHit) {
      if (!expKey && sftHit.ansLetter) { expKey = sftHit.ansLetter; counters.sftAnswersFilled++; }
      if (!explanation && sftHit.explanation) { explanation = sftHit.explanation; counters.sftExplanationsFilled++; }
    }

    // Enrichment step 2: canonical book page markdown inline Ans.X
    if (!expKey && raw.externalBookId) {
      const pageAns = pageAnsIndex.get(`${raw.externalBookId}|${norm(stem).slice(0, 70)}`);
      if (pageAns) { expKey = pageAns; counters.pageAnswersFilled++; }
    }

    const { options, hasVerifiedKey } = parseMcqOptions(raw.rawOptions, expKey, raw.ansText, explanation, stem);
    const kind = normalizeKind(raw.rawKind, Boolean(options));
    let modelAnswer = sanitizeText(raw.modelAnswer) || null;
    if (!options && !modelAnswer && explanation) modelAnswer = explanation.slice(0, 8000);

    let answerStatus = 'verified';
    if (kind === 'mcq' || kind === 'cloze') {
      if (!hasVerifiedKey && explanation) answerStatus = 'needs_answer';
      else if (!hasVerifiedKey && !explanation) answerStatus = 'needs_both';
      else if (hasVerifiedKey && !explanation) answerStatus = 'needs_explanation';
    } else {
      if (!modelAnswer && !explanation) answerStatus = 'needs_both';
      else if (!explanation) answerStatus = 'needs_explanation';
      else if (!modelAnswer) answerStatus = 'needs_answer';
    }

    const { subjectCode, topicCode } = classifyFull(raw.rawSubject, `${raw.rawChapter || ''} ${raw.rawTopic || ''}`, stem, raw.relPath, raw.bookTitle);
    const hashHex = contentHashBuf(stem, options || []).toString('hex');

    if (raw.externalBookId && !books.has(raw.externalBookId)) {
      upsertBook({
        id: deterministicUuid(`book:${raw.externalBookId}`),
        externalBookId: raw.externalBookId,
        slug: raw.externalBookId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 80),
        title: raw.bookTitle || raw.externalBookId,
        series: detectSeries(raw.bookTitle || raw.externalBookId, []),
        subjectCode,
        paper: parsePaper(raw.paper || raw.bookTitle),
        examTrack: raw.examTrack || null,
        contentType: 'question_bank',
        language: raw.language || 'bn_en',
        totalPages: 0,
        sourceDataset: raw.sourceDataset || 'extracted_parsed_data',
        folderHierarchy: [raw.relPath || ''].filter(Boolean),
      });
    }

    const bookObj = raw.externalBookId ? books.get(raw.externalBookId) : null;
    const bookId = bookObj ? bookObj.id : null;
    const chapterTitle = sanitizeText(raw.rawChapter || '');

    const prev = byHash.get(hashHex);
    if (!prev) {
      byHash.set(hashHex, {
        id: deterministicUuid(hashHex),
        hashHex,
        kind,
        subjectCode,
        topicCode,
        subtopicLabel: sanitizeText(raw.subtopicLabel || '') || null,
        difficulty: normalizeDifficulty(raw.difficulty),
        stem,
        options,
        modelAnswer,
        explanation: explanation ? explanation.slice(0, 19500) : null,
        answerStatus,
        isApproved: (kind === 'mcq' || kind === 'cloze') ? hasVerifiedKey : Boolean(modelAnswer || explanation),
        bookId,
        bookChapterTitle: chapterTitle || null,
        examTrack: raw.examTrack || null,
        language: raw.language || 'bn_en',
        unis: raw.unis || [],
        bookRef: raw.bookTitle || raw.relPath || null,
        pageNumber: raw.pageNumber || null,
        sessionLabel: raw.sessionLabel || null,
      });
    } else {
      counters.duplicatesCollapsed++;
      // Upgrade duplicate with verified answer / richer explanation / book link
      const prevReady = prev.answerStatus === 'verified' || prev.answerStatus === 'needs_explanation';
      const nextReady = answerStatus === 'verified' || answerStatus === 'needs_explanation';
      if (!prevReady && nextReady && options) {
        prev.options = options;
        prev.kind = kind;
        prev.answerStatus = answerStatus;
        prev.isApproved = (kind === 'mcq' || kind === 'cloze') ? hasVerifiedKey : Boolean(modelAnswer || explanation);
      }
      if (!prev.explanation && explanation) {
        prev.explanation = explanation.slice(0, 19500);
        if (prev.answerStatus === 'needs_explanation') prev.answerStatus = 'verified';
        if (prev.answerStatus === 'needs_both' && prev.kind !== 'mcq') prev.answerStatus = 'verified';
      }
      if (!prev.modelAnswer && modelAnswer) prev.modelAnswer = modelAnswer;
      if (!prev.bookId && bookId) { prev.bookId = bookId; prev.bookChapterTitle = prev.bookChapterTitle || chapterTitle || null; }
      for (const u of (raw.unis || [])) if (!prev.unis.includes(u)) prev.unis.push(u);
    }
  }

  console.log('3/4 Scanning extracted_parsed_data + tools_extracted_data JSONs...');
  const epdDirs = [
    path.join(datasetsRoot, 'datasets_for_ai', 'extracted_parsed_data'),
    path.join(datasetsRoot, 'tools_extracted_data'),
  ];
  for (const dir of epdDirs) {
    for (const file of walkJsonFiles(dir)) {
      let data;
      try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
      const relPath = path.relative(datasetsRoot, file).replace(/\\/g, '/');
      const topBook = relPath.split('/').slice(0, 3).join('/');
      for (const { q, ctx } of extractQuestions(data, { filePath: relPath })) {
        const se = sanitizeText(q.stem_en ?? '');
        const sb = sanitizeText(q.stem_bn ?? '');
        const stem = q.stem_primary || (se && sb && se !== sb ? `${sb}\n${se}` : (sb || se)) || q.stem || q.question_text || q.question || '';
        const solBn = sanitizeText(q.explanation_bn ?? '');
        const solEn = sanitizeText(q.explanation_en ?? '');
        const exp = q.solution_markdown || (solBn && solEn && solBn !== solEn ? `${solBn}\n\n${solEn}` : (solBn || solEn)) || q.explanation || q.solution || '';
        const provUni = Array.isArray(q.provenance) && q.provenance[0]?.university_code;
        const bookTitle = sanitizeText(ctx.bookTitle || relPath.split('/')[2] || topBook);
        addItem({
          extId: q.id ? String(q.id) : null,
          stem,
          rawOptions: q.options ?? q.choices,
          ansKey: q.correct_option ?? q.correct_answer ?? q.answer ?? q.correct ?? q.ans,
          ansText: q.correct_answer_text,
          modelAnswer: q.model_answer ?? q.correct_answer_text,
          explanation: exp,
          rawKind: q.item_type ?? q.question_type,
          rawSubject: q.subject_slug || q.subject || ctx.subject || '',
          rawChapter: q.chapter_name || q.chapter || q.topic_slug || ctx.chapter || '',
          rawTopic: `${q.topic_slug || ''} ${q.subtopic_slug || ''} ${q.topic || ''} ${ctx.topic || ''}`,
          subtopicLabel: q.subtopic_slug || q.subtopic || null,
          difficulty: q.difficulty ?? q.difficulty_rating,
          unis: inferUnis(relPath, provUni || q.university || q.university_tag || q.institution || ctx.university),
          externalBookId: `epd::${topBook}`,
          bookTitle,
          paper: q.paper || relPath,
          examTrack: q.exam_track || null,
          language: se && sb ? 'bn_en' : (sb ? 'bn' : 'en'),
          sourceDataset: 'extracted_parsed_data',
          relPath,
          passage: ctx.passage || null,
        });
      }
    }
  }

  console.log('4/4 Scanning categorized_questions_v2.jsonl (including aapathshala books & medical circle)...');
  const catV2 = path.join(datasetsRoot, 'Books', 'ai_training_data', 'categorized', 'categorized_questions_v2.jsonl');
  for await (const q of readResilientJsonl(catV2)) {
    addItem({
      extId: q.id ? String(q.id) : null,
      stem: q.question || q.stem || '',
      rawOptions: q.options,
      ansKey: q.correct_answer ?? q.answer ?? q.correct_option,
      ansText: null,
      modelAnswer: null,
      explanation: q.solution || '',
      rawKind: q.question_type,
      rawSubject: q.subject || '',
      rawChapter: q.chapter || '',
      rawTopic: `${q.chapter || ''} ${q.paper || ''}`,
      subtopicLabel: q.chapter || null,
      difficulty: 'medium',
      unis: inferUnis(q.book_title || '', q.university),
      externalBookId: q.book_id ? String(q.book_id) : null,
      bookTitle: q.book_title || null,
      paper: q.paper || q.book_title || '',
      examTrack: q.exam_track || null,
      language: q.language || 'bn_en',
      sourceDataset: q.source || 'categorized_questions_v2',
      relPath: q.book_title || '',
      sessionLabel: q.session || null,
    });
  }

  const questions = [...byHash.values()];
  const payload = {
    meta: { generatedAt: new Date().toISOString(), ...counters, uniqueBooks: books.size, uniqueQuestions: questions.length },
    books: [...books.values()],
    questions,
  };
  const summary = {
    ...payload.meta,
    byKind: {},
    byAnswerStatus: {},
    bySubject: {},
    approvedCount: questions.filter((x) => x.isApproved).length,
    approvedMcqCount: questions.filter((x) => x.isApproved && (x.kind === 'mcq' || x.kind === 'cloze')).length,
  };
  for (const q of questions) {
    summary.byKind[q.kind] = (summary.byKind[q.kind] || 0) + 1;
    summary.byAnswerStatus[q.answerStatus] = (summary.byAnswerStatus[q.answerStatus] || 0) + 1;
    summary.bySubject[q.subjectCode] = (summary.bySubject[q.subjectCode] || 0) + 1;
  }

  const lines = [JSON.stringify({ _type: 'header', books: payload.books }), ...questions.map((q) => JSON.stringify(q))].join('\n');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, zlib.gzipSync(Buffer.from(lines, 'utf8')));
  console.log(JSON.stringify(summary, null, 2));
}

async function cmdImport(inFile) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL required');
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
  const rawLines = zlib.gunzipSync(fs.readFileSync(inFile)).toString('utf8').split('\n').filter(Boolean);
  let booksList = [];
  let rows = [];
  const first = JSON.parse(rawLines[0]);
  if (first._type === 'header') {
    booksList = first.books || [];
    rows = rawLines.slice(1).map((l) => JSON.parse(l));
  } else {
    rows = rawLines.map((l) => JSON.parse(l));
  }
  console.log(`Importing ${booksList.length} books and ${rows.length} deduplicated questions...`);

  const client = await pool.connect();
  try {
    const { rows: subjRows } = await client.query(`SELECT id, code FROM content.subjects`);
    const subjByCode = new Map(subjRows.map((s) => [s.code, Number(s.id)]));

    const { rows: topicRows } = await client.query(
      `SELECT t.id, t.code, t.chapter_id, s.code AS subject_code
       FROM content.topics t
       JOIN content.chapters c ON c.id = t.chapter_id
       JOIN content.subjects s ON s.id = c.subject_id`,
    );
    const topicByPair = new Map();
    const fallbackTopicBySubject = new Map();
    const chapterByTopicId = new Map();
    for (const t of topicRows) {
      topicByPair.set(`${t.subject_code}:${t.code}`, Number(t.id));
      chapterByTopicId.set(Number(t.id), Number(t.chapter_id));
      if (!fallbackTopicBySubject.has(t.subject_code)) fallbackTopicBySubject.set(t.subject_code, Number(t.id));
    }

    await client.query('BEGIN');

    for (let i = 0; i < booksList.length; i += 400) {
      const slice = booksList.slice(i, i + 400);
      await client.query(
        `INSERT INTO content.books (id, external_book_id, slug, title, series_or_publisher, subject_id, paper, exam_track, content_type, language, total_pages, source_dataset, folder_hierarchy)
         SELECT x.id, x.ext_id, x.slug, x.title, x.series, x.sid, x.paper, x.track, x.ctype, x.lang, x.pages, x.src,
                ARRAY(SELECT jsonb_array_elements_text(x.hier))
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::smallint[], $7::smallint[], $8::text[], $9::text[], $10::text[], $11::int[], $12::text[], $13::jsonb[])
           AS x(id, ext_id, slug, title, series, sid, paper, track, ctype, lang, pages, src, hier)
         ON CONFLICT (external_book_id) DO UPDATE SET
           title = EXCLUDED.title,
           subject_id = COALESCE(EXCLUDED.subject_id, content.books.subject_id),
           total_pages = GREATEST(content.books.total_pages, EXCLUDED.total_pages)`,
        [
          slice.map((b) => b.id),
          slice.map((b) => b.externalBookId),
          slice.map((b) => b.slug),
          slice.map((b) => b.title.slice(0, 400)),
          slice.map((b) => b.series || null),
          slice.map((b) => subjByCode.get(b.subjectCode) ?? null),
          slice.map((b) => Number(b.paper || 0)),
          slice.map((b) => b.examTrack || null),
          slice.map((b) => b.contentType || 'question_bank'),
          slice.map((b) => b.language || 'bn_en'),
          slice.map((b) => Number(b.totalPages || 0)),
          slice.map((b) => b.sourceDataset || 'prep404'),
          slice.map((b) => JSON.stringify(b.folderHierarchy || [])),
        ],
      );
    }

    const { rows: dbBooks } = await client.query(`SELECT id, external_book_id FROM content.books`);
    const validBookIds = new Set(dbBooks.map((b) => b.id));

    // Populate content.book_chapters from unique (bookId, chapterTitle) pairs
    const bookChapterPairs = new Map();
    for (const r of rows) {
      if (!r.bookId || !validBookIds.has(r.bookId)) continue;
      const chTitle = (r.bookChapterTitle || r.topicCode || 'General').slice(0, 200);
      const tid = topicByPair.get(`${r.subjectCode}:${r.topicCode}`) ?? fallbackTopicBySubject.get(r.subjectCode);
      const cid = tid ? chapterByTopicId.get(tid) : null;
      const chCode = chTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || `ch_${cid || 'gen'}`;
      const k = `${r.bookId}|${chCode}`;
      if (!bookChapterPairs.has(k)) {
        bookChapterPairs.set(k, { bookId: r.bookId, chapterId: cid ?? null, code: chCode, title: chTitle });
      }
    }
    const bcList = [...bookChapterPairs.values()];
    for (let i = 0; i < bcList.length; i += 400) {
      const slice = bcList.slice(i, i + 400);
      await client.query(
        `INSERT INTO content.book_chapters (book_id, chapter_id, code, title)
         SELECT x.bid, x.cid, x.code, x.title
         FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[]) AS x(bid, cid, code, title)
         ON CONFLICT (book_id, code) DO UPDATE SET chapter_id = COALESCE(content.book_chapters.chapter_id, EXCLUDED.chapter_id)`,
        [slice.map((x) => x.bookId), slice.map((x) => x.chapterId), slice.map((x) => x.code), slice.map((x) => x.title)],
      );
    }
    const { rows: dbBookChaps } = await client.query(`SELECT id, book_id, code FROM content.book_chapters`);
    const bcIdByKey = new Map(dbBookChaps.map((x) => [`${x.book_id}|${x.code}`, Number(x.id)]));

    let inserted = 0;
    const CHUNK = 350;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const qIds = [], qKinds = [], qStems = [], qExps = [], qTopics = [], qDiffs = [], qStatuses = [], qHashes = [];
      const qBooks = [], qBookChaps = [], qSubs = [], qTracks = [], qLangs = [], qAnsStat = [], qModelAns = [];
      const optQids = [], optPos = [], optBody = [], optCorr = [];
      const qvQids = [], qvTopics = [], qvSubjs = [], qvDiffs = [], qvStems = [], qvOpts = [], qvCorr = [], qvExps = [], qvKinds = [], qvModelAns = [];
      const srcQids = [], srcInsts = [], srcBooks = [], srcRefs = [], srcSess = [];

      for (const r of slice) {
        const tid = topicByPair.get(`${r.subjectCode}:${r.topicCode}`) ?? fallbackTopicBySubject.get(r.subjectCode);
        if (!tid) continue;
        const kind = r.kind || 'mcq';
        const isMcq = kind === 'mcq' || kind === 'cloze';
        const opts = Array.isArray(r.options) ? r.options : [];
        const corrIdx = isMcq ? (opts.findIndex((o) => o.isCorrect) + 1) : 0;
        const canApprove = Boolean(r.isApproved && (!isMcq || corrIdx >= 1));
        const bookId = r.bookId && validBookIds.has(r.bookId) ? r.bookId : null;
        const chTitle = (r.bookChapterTitle || r.topicCode || 'General').slice(0, 200);
        const cid = chapterByTopicId.get(tid);
        const chCode = chTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60) || `ch_${cid || 'gen'}`;
        const bookChapId = bookId ? (bcIdByKey.get(`${bookId}|${chCode}`) ?? null) : null;

        qIds.push(r.id);
        qKinds.push(kind);
        qStems.push(r.stem);
        qExps.push(r.explanation ?? null);
        qTopics.push(tid);
        qDiffs.push(r.difficulty || 'medium');
        // Insert all rows as 'in_review' first so options & question_versions exist before promoting approved rows
        qStatuses.push('in_review');
        qHashes.push(Buffer.from(r.hashHex, 'hex'));
        qBooks.push(bookId);
        qBookChaps.push(bookChapId);
        qSubs.push(r.subtopicLabel ?? null);
        qTracks.push(r.examTrack ?? null);
        qLangs.push(r.language || 'bn_en');
        qAnsStat.push(r.answerStatus || 'verified');
        qModelAns.push(r.modelAnswer ?? null);

        opts.forEach((o, idx) => {
          optQids.push(r.id);
          optPos.push(idx + 1);
          optBody.push(o.body);
          optCorr.push(Boolean(o.isCorrect));
        });

        if (canApprove) {
          qvQids.push(r.id);
          qvTopics.push(tid);
          qvSubjs.push(r.subjectCode);
          qvDiffs.push(r.difficulty || 'medium');
          qvStems.push(r.stem);
          qvOpts.push(JSON.stringify(opts.map((o, idx) => ({ pos: idx + 1, body: o.body }))));
          qvCorr.push(corrIdx >= 1 ? corrIdx : null);
          qvExps.push(r.explanation ?? null);
          qvKinds.push(kind);
          qvModelAns.push(r.modelAnswer ?? null);
        }

        const instList = Array.isArray(r.unis) && r.unis.length ? r.unis : ['GENERAL'];
        for (const u of instList) {
          srcQids.push(r.id);
          srcInsts.push(u);
          srcBooks.push(bookId);
          srcRefs.push(r.bookRef ? String(r.bookRef).slice(0, 240) : null);
          srcSess.push(r.sessionLabel ? String(r.sessionLabel).slice(0, 60) : null);
        }
      }

      if (!qIds.length) continue;

      const { rows: insertedRows } = await client.query(
        `INSERT INTO content.questions
           (id, kind, stem, explanation, topic_id, difficulty, status, content_hash, version, approved_version, created_by,
            book_id, book_chapter_id, subtopic_label, exam_track, language, answer_status, model_answer)
         SELECT x.id, x.kind, x.stem, x.exp, x.tid, x.diff::content.difficulty, x.st::content.question_status, x.hash, 1, NULL, $13::uuid,
                x.bid, x.bcid, x.sub, x.trk, x.lng, x.ast, x.mans
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::bytea[],
                     $9::uuid[], $10::text[], $11::text[], $12::text[], $14::text[], $15::text[], $16::int[])
           AS x(id, kind, stem, exp, tid, diff, st, hash, bid, sub, trk, lng, ast, mans, bcid)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [qIds, qKinds, qStems, qExps, qTopics, qDiffs, qStatuses, qHashes, qBooks, qSubs, qTracks, qLangs, SYSTEM_ACTOR, qAnsStat, qModelAns, qBookChaps],
      );

      // Even for questions that matched existing hash (e.g. previous 27.4k import), enrich book/chapter/answer_status/model_answer cleanly
      await client.query(
        `UPDATE content.questions q SET
           book_id = COALESCE(q.book_id, x.bid),
           book_chapter_id = COALESCE(q.book_chapter_id, x.bcid),
           subtopic_label = COALESCE(q.subtopic_label, x.sub),
           exam_track = COALESCE(q.exam_track, x.trk),
           language = COALESCE(NULLIF(q.language, ''), x.lng),
           answer_status = x.ast,
           model_answer = COALESCE(q.model_answer, x.mans),
           explanation = COALESCE(q.explanation, x.exp)
         FROM unnest($1::bytea[], $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::int[])
           AS x(hash, bid, sub, trk, lng, ast, mans, exp, bcid)
         WHERE q.content_hash = x.hash AND q.status <> 'retired'`,
        [qHashes, qBooks, qSubs, qTracks, qLangs, qAnsStat, qModelAns, qExps, qBookChaps],
      );

      const keptSet = new Set(insertedRows.map((x) => x.id));
      inserted += keptSet.size;

      if (keptSet.size) {
        const fOptQ = [], fOptP = [], fOptB = [], fOptC = [];
        for (let k = 0; k < optQids.length; k++) {
          if (!keptSet.has(optQids[k])) continue;
          fOptQ.push(optQids[k]); fOptP.push(optPos[k]); fOptB.push(optBody[k]); fOptC.push(optCorr[k]);
        }
        if (fOptQ.length) {
          await client.query(
            `INSERT INTO content.question_options (question_id, position, body, is_correct)
             SELECT * FROM unnest($1::uuid[], $2::smallint[], $3::text[], $4::boolean[])
             ON CONFLICT DO NOTHING`,
            [fOptQ, fOptP, fOptB, fOptC],
          );
        }

        const fQ = [], fT = [], fS = [], fD = [], fSt = [], fO = [], fCo = [], fEx = [], fK = [], fMa = [];
        const bQ = [], bS = [], bD = [], bSt = [], bO = [], bCo = [];
        for (let k = 0; k < qvQids.length; k++) {
          if (!keptSet.has(qvQids[k])) continue;
          fQ.push(qvQids[k]); fT.push(qvTopics[k]); fS.push(qvSubjs[k]); fD.push(qvDiffs[k]);
          fSt.push(qvStems[k]); fO.push(qvOpts[k]); fCo.push(qvCorr[k]); fEx.push(qvExps[k]); fK.push(qvKinds[k]); fMa.push(qvModelAns[k]);
          if ((qvKinds[k] === 'mcq' || qvKinds[k] === 'cloze') && qvCorr[k] !== null) {
            bQ.push(qvQids[k]); bS.push(qvSubjs[k]); bD.push(qvDiffs[k]); bSt.push(qvStems[k]); bO.push(qvOpts[k]); bCo.push(qvCorr[k]);
          }
        }
        if (fQ.length) {
          await client.query(
            `INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, approved_by, kind, model_answer)
             SELECT x.qid, 1, x.tid, x.sc, x.diff::content.difficulty, x.stem, x.opts::jsonb, x.corr, x.exp, $9::uuid, x.kind, x.mans
             FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::text[], $10::text[], $11::text[])
               AS x(qid, tid, sc, diff, stem, opts, corr, exp, kind, mans)
             ON CONFLICT (question_id, version) DO NOTHING`,
            [fQ, fT, fS, fD, fSt, fO, fCo, fEx, SYSTEM_ACTOR, fK, fMa],
          );
          await client.query(`UPDATE content.questions SET status = 'approved', approved_version = 1 WHERE id = ANY($1::uuid[]) AND approved_version IS NULL`, [fQ]);
          if (bQ.length) {
            const aIdx = bQ.map((id) => fQ.indexOf(id));
            await client.query(
              `INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, is_current)
               SELECT x.qid, 1, x.tid, x.sc, x.diff, x.stem, x.opts::jsonb, x.corr, x.exp, true
               FROM unnest($1::uuid[], $2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::smallint[], $8::text[]) AS x(qid, tid, sc, diff, stem, opts, corr, exp)
               ON CONFLICT (question_id, version) DO NOTHING`,
              [bQ, aIdx.map((idx) => fT[idx]), bS, bD, bSt, bO, bCo, aIdx.map((idx) => fEx[idx])],
            );
            await client.query(
              `INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current)
               SELECT x.qid, 1, x.sc, x.diff, x.stem, x.opts::jsonb, x.corr, true
               FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::smallint[]) AS x(qid, sc, diff, stem, opts, corr)
               ON CONFLICT (question_id, version) DO NOTHING`,
              [bQ, bS, bD, bSt, bO, bCo],
            );
          }
        }

        const fSrcQ = [], fSrcI = [], fSrcB = [], fSrcR = [], fSrcS = [];
        for (let k = 0; k < srcQids.length; k++) {
          if (!keptSet.has(srcQids[k])) continue;
          fSrcQ.push(srcQids[k]); fSrcI.push(srcInsts[k]); fSrcB.push(srcBooks[k]); fSrcR.push(srcRefs[k]); fSrcS.push(srcSess[k]);
        }
        if (fSrcQ.length) {
          await client.query(
            `INSERT INTO content.question_sources (question_id, institution_code, exam_year, book_id, book_ref, session_label)
             SELECT qid, inst, 0, bid, bref, sess FROM unnest($1::uuid[], $2::text[], $3::uuid[], $4::text[], $5::text[]) AS x(qid, inst, bid, bref, sess)
             ON CONFLICT (question_id, institution_code, exam_year) DO UPDATE SET
               book_id = COALESCE(content.question_sources.book_id, EXCLUDED.book_id),
               book_ref = COALESCE(content.question_sources.book_ref, EXCLUDED.book_ref),
               session_label = COALESCE(content.question_sources.session_label, EXCLUDED.session_label)`,
            [fSrcQ, fSrcI, fSrcB, fSrcR, fSrcS],
          );
        }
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
    console.log(JSON.stringify({ insertedNewQuestions: inserted, totalBooks: booksList.length, totalAttempted: rows.length }, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

const [, , mode, arg1, arg2] = process.argv;
if (mode === 'export-all' && arg1 && arg2) {
  await cmdExportAll(arg1, arg2);
} else if (mode === 'export' && arg1 && arg2) {
  await cmdExportAll(arg1, arg2);
} else if (mode === 'import' && arg1) {
  await cmdImport(arg1);
} else {
  console.error('Usage: import_clean_bank.mjs export-all <datasetsRootDir> <out.jsonl.gz> | import <in.jsonl.gz>');
  process.exit(1);
}
