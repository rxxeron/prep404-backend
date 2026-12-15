import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emitCatalogChanged } from './catalog.ts';

interface UniSeed {
  slug: string;
  code: string;
  name: string;
  shortName: string;
  campus: string;
  website: string;
  admissionUrl: string;
  examFormatType: 'centralized' | 'faculty_wide' | 'department_wise';
  examPatternSummary: string;
  themeGradientHex: string[];
  accentColorHex: string;
  defaultDepartmentLabel: string;
  units: Array<{ code: string; name: string }>;
  programs: Array<{ unitCode: string; slug: string; name: string; track: 'engineering' | 'science' | 'business' | 'arts' | 'medical' | 'law' | 'other'; trackCategory: string; credits: number; duration: number }>;
  cycle: { label: string; season: string; academicYear: number; slotTitle: string; applicationFee: string; applicationFeePaisa: number; venue: string; notes: string; sourceUrl: string };
}

const UNIVERSITIES: UniSeed[] = [
  {
    slug: 'nsu', code: 'NSU', name: 'North South University', shortName: 'North South',
    campus: 'Plot 15, Block B, Bashundhara R/A, Dhaka-1229',
    website: 'https://www.northsouth.edu', admissionUrl: 'https://admissions.northsouth.edu',
    examFormatType: 'centralized',
    examPatternSummary: 'Centralized university test covering English, Mathematics, Analytical & Essay with department cutoffs.',
    themeGradientHex: ['#1B365D', '#2C5E9E', '#3B82F6'], accentColorHex: '#3B82F6', defaultDepartmentLabel: 'Electrical & Computer Eng (SEPS)',
    units: [
      { code: 'SEPS', name: 'School of Engineering and Physical Sciences' },
      { code: 'SBE', name: 'School of Business and Economics' },
      { code: 'SHLS', name: 'School of Health and Life Sciences' },
      { code: 'SHSS', name: 'School of Humanities and Social Sciences' },
    ],
    programs: [
      { unitCode: 'SBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'SBE', slug: 'econ', name: 'B.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SEPS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 148, duration: 4 },
      { unitCode: 'SEPS', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'SEPS', slug: 'cee', name: 'B.Sc. in Civil & Environmental Engineering (CEE)', track: 'engineering', trackCategory: 'engineering', credits: 149, duration: 4 },
      { unitCode: 'SEPS', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 177, duration: 5 },
      { unitCode: 'SHLS', slug: 'pharm', name: 'Bachelor of Pharmacy Professional (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'SHLS', slug: 'biochem', name: 'B.Sc. in Biochemistry & Biotechnology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SHLS', slug: 'microbio', name: 'B.Sc. in Microbiology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SHSS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'SHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Undergraduate Intake', applicationFee: 'BDT 1,500', applicationFeePaisa: 150000,
      venue: 'NSU Main Campus, Bashundhara R/A, Dhaka',
      notes: 'Official exam date and slot schedule published on NSU Admissions portal.',
      sourceUrl: 'https://admissions.northsouth.edu/',
    },
  },
  {
    slug: 'brac', code: 'BRACU', name: 'BRAC University', shortName: 'BRAC University',
    campus: 'Kha 224, Bir Uttam Rafiqul Islam Avenue, Merul Badda, Dhaka 1212',
    website: 'https://www.bracu.ac.bd', admissionUrl: 'https://admissions.bracu.ac.bd',
    examFormatType: 'centralized',
    examPatternSummary: 'Centralized assessment for English, Mathematics, and Written Expression across disciplines.',
    themeGradientHex: ['#542747', '#7A3667', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'CSE & Data Science (SDS)',
    units: [
      { code: 'BBS', name: 'BRAC Business School' },
      { code: 'SDS', name: 'School of Data and Sciences' },
      { code: 'SOE', name: 'School of Engineering' },
      { code: 'SHSS', name: 'School of Humanities and Social Sciences' },
      { code: 'SOL', name: 'School of Law' },
      { code: 'SPHR', name: 'School of Pharmacy' },
      { code: 'ARC', name: 'Department of Architecture' },
    ],
    programs: [
      { unitCode: 'BBS', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'SDS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'SDS', slug: 'cs', name: 'B.Sc. in Computer Science (CS)', track: 'engineering', trackCategory: 'engineering', credits: 136, duration: 4 },
      { unitCode: 'SOE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'SOE', slug: 'ece', name: 'B.Sc. in Electronic and Communication Engineering (ECE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'ARC', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 177, duration: 5 },
      { unitCode: 'SPHR', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm Hons)', track: 'medical', trackCategory: 'pharmacy', credits: 164, duration: 4 },
      { unitCode: 'SOL', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 135, duration: 4 },
      { unitCode: 'SHSS', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Assessment', applicationFee: 'BDT 1,500', applicationFeePaisa: 150000,
      venue: 'BRAC University Merul Badda Campus, Dhaka',
      notes: 'Official schedule published via BRAC University Admissions portal.',
      sourceUrl: 'https://admissions.bracu.ac.bd/',
    },
  },
  {
    slug: 'ewu', code: 'EWU', name: 'East West University', shortName: 'East West',
    campus: 'A/2, Jahurul Islam Avenue, Aftabnagar, Dhaka-1212',
    website: 'https://www.ewubd.edu', admissionUrl: 'https://admission.ewubd.edu',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'Faculty-wide exams separated by Faculty of Business, Sciences & Engineering, and Liberal Arts.',
    themeGradientHex: ['#6B1D2F', '#9E2A2B', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'Faculty of Sciences & Engineering',
    units: [
      { code: 'FBE', name: 'Faculty of Business and Economics' },
      { code: 'FSE', name: 'Faculty of Sciences and Engineering' },
      { code: 'FLASS', name: 'Faculty of Liberal Arts and Social Sciences' },
    ],
    programs: [
      { unitCode: 'FBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'FBE', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'FSE', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'FSE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'FSE', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 151, duration: 4 },
      { unitCode: 'FSE', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 158, duration: 4 },
      { unitCode: 'FLASS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'FLASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 123, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Test', applicationFee: 'BDT 1,200', applicationFeePaisa: 120000,
      venue: 'EWU Campus, Aftabnagar, Dhaka',
      notes: 'Refer to admission.ewubd.edu for official intake dates.',
      sourceUrl: 'https://admission.ewubd.edu/',
    },
  },
  {
    slug: 'aust', code: 'AUST', name: 'Ahsanullah University of Science and Technology', shortName: 'Ahsanullah',
    campus: '141 & 142, Love Road, Tejgaon Industrial Area, Dhaka-1208',
    website: 'https://www.aust.edu', admissionUrl: 'https://admission.aust.edu',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'Faculty-wide Engineering MCQ exam covering Math, Physics, Chemistry & English.',
    themeGradientHex: ['#0D3B2E', '#1B6B52', '#FFD166'], accentColorHex: '#10B981', defaultDepartmentLabel: 'Faculty of Engineering (FET)',
    units: [
      { code: 'FET', name: 'Faculty of Engineering & Technology' },
      { code: 'FAP', name: 'Faculty of Architecture & Planning' },
      { code: 'FBSS', name: 'Faculty of Business and Social Sciences' },
    ],
    programs: [
      { unitCode: 'FET', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FET', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FET', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FET', slug: 'me', name: 'B.Sc. in Mechanical Engineering (ME)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FET', slug: 'ipe', name: 'B.Sc. in Industrial & Production Engineering (IPE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FET', slug: 'te', name: 'B.Sc. in Textile Engineering (TE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'FAP', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 195, duration: 5 },
      { unitCode: 'FBSS', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 132, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Undergraduate Entrance Intake', applicationFee: 'BDT 1,200', applicationFeePaisa: 120000,
      venue: 'AUST Permanent Campus, Tejgaon, Dhaka',
      notes: 'Refer to admission.aust.edu for merit list and intake notice.',
      sourceUrl: 'https://admission.aust.edu/',
    },
  },
  {
    slug: 'aiub', code: 'AIUB', name: 'American International University-Bangladesh', shortName: 'AIUB',
    campus: '408/1, Kuratoli, Khilkhet, Dhaka 1229',
    website: 'https://www.aiub.edu', admissionUrl: 'https://admission.aiub.edu',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'Faculty-wide exams for FST/Engineering (MCQ + Written, no calculator) and Business.',
    themeGradientHex: ['#003865', '#1A5F7A', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'Science & Technology (FST)',
    units: [
      { code: 'FST', name: 'Faculty of Science & Technology' },
      { code: 'FE', name: 'Faculty of Engineering' },
      { code: 'FBA', name: 'Faculty of Business Administration' },
      { code: 'FHLS', name: 'Faculty of Health & Life Sciences' },
      { code: 'FASS', name: 'Faculty of Arts & Social Sciences' },
    ],
    programs: [
      { unitCode: 'FST', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 148, duration: 4 },
      { unitCode: 'FE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'FE', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 180, duration: 5 },
      { unitCode: 'FBA', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'FBA', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'FHLS', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'FASS', slug: 'llb', name: 'Bachelor of Laws (LL.B.)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'FASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Test', applicationFee: 'BDT 1,000', applicationFeePaisa: 100000,
      venue: 'AIUB Campus, Kuratoli, Khilkhet, Dhaka',
      notes: 'Refer to admission.aiub.edu for official slot dates.',
      sourceUrl: 'https://admission.aiub.edu/',
    },
  },
  {
    slug: 'uiu', code: 'UIU', name: 'United International University', shortName: 'UIU',
    campus: 'United City, Madani Avenue, Badda, Dhaka 1212',
    website: 'https://www.uiu.ac.bd', admissionUrl: 'https://admission.uiu.ac.bd',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'School-wide examinations for Science & Engineering, Business, and Life Sciences.',
    themeGradientHex: ['#993300', '#CC5500', '#FFD166'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'School of Science & Engineering',
    units: [
      { code: 'SOSE', name: 'School of Science and Engineering' },
      { code: 'SOBE', name: 'School of Business and Economics' },
      { code: 'SLHS', name: 'School of Life and Health Sciences' },
      { code: 'SHSS', name: 'School of Humanities and Social Sciences' },
    ],
    programs: [
      { unitCode: 'SOSE', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 141, duration: 4 },
      { unitCode: 'SOSE', slug: 'ds', name: 'B.Sc. in Data Science (DS)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SOSE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SOSE', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 150, duration: 4 },
      { unitCode: 'SOBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 126, duration: 4 },
      { unitCode: 'SOBE', slug: 'econ', name: 'B.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SLHS', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Undergraduate Intake', applicationFee: 'BDT 1,000', applicationFeePaisa: 100000,
      venue: 'UIU Campus, United City, Madani Avenue, Dhaka',
      notes: 'Refer to admission.uiu.ac.bd for exam slots.',
      sourceUrl: 'https://admission.uiu.ac.bd/',
    },
  },
  {
    slug: 'uap', code: 'UAP', name: 'University of Asia Pacific', shortName: 'UAP',
    campus: '74/A, Green Road, Farmgate, Dhaka-1205',
    website: 'https://www.uap-bd.edu', admissionUrl: 'https://admission.uap-bd.edu',
    examFormatType: 'department_wise',
    examPatternSummary: 'Department-wise admission tests tailored per CSE, EEE, Pharmacy, Architecture, BBA, Law & English.',
    themeGradientHex: ['#3C2050', '#5E3A7D', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'School of Engineering',
    units: [
      { code: 'SOE', name: 'School of Engineering' },
      { code: 'SESD', name: 'School of Environmental Sciences and Design' },
      { code: 'SOB', name: 'School of Business' },
      { code: 'SOM', name: 'School of Pharmacy' },
      { code: 'SHSS', name: 'School of Humanities and Social Sciences' },
    ],
    programs: [
      { unitCode: 'SOE', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 155, duration: 4 },
      { unitCode: 'SOE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 155, duration: 4 },
      { unitCode: 'SOE', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 160, duration: 4 },
      { unitCode: 'SESD', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 195, duration: 5 },
      { unitCode: 'SOB', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'SOM', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm Hons)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'SHSS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 135, duration: 4 },
      { unitCode: 'SHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Departmental Admission Intake', applicationFee: 'BDT 1,200', applicationFeePaisa: 120000,
      venue: 'UAP Campus, 74/A Green Road, Farmgate, Dhaka',
      notes: 'Refer to admission.uap-bd.edu for departmental schedules.',
      sourceUrl: 'https://admission.uap-bd.edu/',
    },
  },
  {
    slug: 'iub', code: 'IUB', name: 'Independent University, Bangladesh', shortName: 'IUB',
    campus: 'Plot 16, Block B, Bashundhara R/A, Dhaka-1229',
    website: 'https://www.iub.edu.bd', admissionUrl: 'https://admission.iub.edu.bd',
    examFormatType: 'centralized',
    examPatternSummary: 'Centralized admission test evaluating English and Quantitative Math proficiency.',
    themeGradientHex: ['#1E293B', '#334155', '#3B82F6'], accentColorHex: '#3B82F6', defaultDepartmentLabel: 'School of Engineering (SETS)',
    units: [
      { code: 'SETS', name: 'School of Engineering, Technology & Sciences' },
      { code: 'SBE', name: 'School of Business and Entrepreneurship' },
      { code: 'SPPH', name: 'School of Pharmacy and Public Health' },
      { code: 'SELS', name: 'School of Environment and Life Sciences' },
      { code: 'SLASS', name: 'School of Liberal Arts and Social Sciences' },
    ],
    programs: [
      { unitCode: 'SETS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SETS', slug: 'cs', name: 'B.Sc. in Computer Science (CS)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SETS', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 124, duration: 4 },
      { unitCode: 'SBE', slug: 'econ', name: 'B.Sc. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SPPH', slug: 'pharm', name: 'Bachelor of Pharmacy Professional (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'SLASS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'SLASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Assessment', applicationFee: 'BDT 1,000', applicationFeePaisa: 100000,
      venue: 'IUB Campus, Bashundhara R/A, Dhaka',
      notes: 'Refer to admission.iub.edu.bd for official test schedule.',
      sourceUrl: 'https://admission.iub.edu.bd/',
    },
  },
];

const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000001';

async function seedUniversities(q: Queryable) {
  const { rows: [{ n }] } = await q.query<any>(`SELECT count(*)::int n FROM institutions WHERE is_active`);
  if (n > 0) return 0;

  let seeded = 0;
  for (const u of UNIVERSITIES) {
    const { rows: [inst] } = await q.query<any>(
      `INSERT INTO institutions (
         code, name, slug, short_name, kind, website, admission_url, campus,
         exam_format_type, exam_pattern_summary, theme_gradient_hex, accent_color_hex, default_department_label, is_active
       ) VALUES ($1,$2,$3,$4,'private_university',$5,$6,$7,$8,$9,$10,$11,$12,true)
       ON CONFLICT (code) DO UPDATE SET
         slug = EXCLUDED.slug, short_name = EXCLUDED.short_name, exam_format_type = EXCLUDED.exam_format_type,
         exam_pattern_summary = EXCLUDED.exam_pattern_summary, theme_gradient_hex = EXCLUDED.theme_gradient_hex,
         accent_color_hex = EXCLUDED.accent_color_hex, default_department_label = EXCLUDED.default_department_label,
         updated_at = now()
       RETURNING id`,
      [
        u.code, u.name, u.slug, u.shortName, u.website, u.admissionUrl, u.campus,
        u.examFormatType, u.examPatternSummary, u.themeGradientHex, u.accentColorHex, u.defaultDepartmentLabel,
      ],
    );

    const unitMap = new Map<string, string>();
    for (const unit of u.units) {
      const { rows: [ur] } = await q.query<any>(
        `INSERT INTO admission_units (institution_id, code, name, is_active) VALUES ($1,$2,$3,true)
         ON CONFLICT (institution_id, code) DO UPDATE SET name = EXCLUDED.name, is_active = true
         RETURNING id`,
        [inst.id, unit.code, unit.name],
      );
      unitMap.set(unit.code, ur.id);
    }

    for (const p of u.programs) {
      const unitId = unitMap.get(p.unitCode) ?? null;
      await q.query(
        `INSERT INTO programs (institution_id, academic_unit_id, slug, name, degree, track, track_category, duration_years, total_credits, is_active)
         VALUES ($1,$2,$3,$4,'bachelor',$5,$6,$7,$8,true)
         ON CONFLICT (institution_id, slug) DO UPDATE SET
           academic_unit_id = EXCLUDED.academic_unit_id, name = EXCLUDED.name, track = EXCLUDED.track,
           track_category = EXCLUDED.track_category, duration_years = EXCLUDED.duration_years,
           total_credits = EXCLUDED.total_credits, is_active = true`,
        [inst.id, unitId, p.slug, p.name, p.track, p.trackCategory, p.duration, p.credits],
      );
    }

    await q.query(
      `INSERT INTO admission_cycles (
         institution_id, label, semester, season, academic_year, slot_number, slot_title,
         application_fee, application_fee_paisa, venue, notes, status, source_url, updated_by
       ) VALUES ($1,$2,$3,$4,$5,1,$6,$7,$8,$9,$10,'upcoming',$11,$12)
       ON CONFLICT (institution_id, label) DO NOTHING`,
      [
        inst.id, u.cycle.label, u.cycle.label, u.cycle.season, u.cycle.academicYear,
        u.cycle.slotTitle, u.cycle.applicationFee, u.cycle.applicationFeePaisa,
        u.cycle.venue, u.cycle.notes, u.cycle.sourceUrl, SYSTEM_ACTOR,
      ],
    );

    await emitCatalogChanged(q, inst.id);
    seeded++;
  }
  return seeded;
}

async function seedEducationalInstitutions(db: Db, seedDir: string) {
  const gzPath = `${seedDir}/bd_institutions.json.gz`;
  if (!existsSync(gzPath)) return 0;
  const rows = JSON.parse(gunzipSync(readFileSync(gzPath)).toString('utf8')) as Array<[
    string, string, string | null, string | null, string | null, string | null, string | null,
    boolean, boolean, boolean, boolean
  ]>;
  const { rows: [{ n }] } = await db.query<any>(`SELECT count(*)::int n FROM educational_institutions`);
  if (n >= rows.length) return 0;

  const chunkSize = 2000;
  let total = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    await db.query(
      `INSERT INTO educational_institutions (
         eiin, name_en, name_bn, division_name, district_name, thana_name, institution_type,
         is_school, is_college, is_madrasa, is_technical
       )
       SELECT * FROM UNNEST(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
         $8::boolean[], $9::boolean[], $10::boolean[], $11::boolean[]
       )
       ON CONFLICT (eiin) DO NOTHING`,
      [
        chunk.map((r) => r[0]),
        chunk.map((r) => r[1]),
        chunk.map((r) => r[2]),
        chunk.map((r) => r[3]),
        chunk.map((r) => r[4]),
        chunk.map((r) => r[5]),
        chunk.map((r) => r[6]),
        chunk.map((r) => r[7]),
        chunk.map((r) => r[8]),
        chunk.map((r) => r[9]),
        chunk.map((r) => r[10]),
      ],
    );
    total += chunk.length;
  }
  return total;
}

async function seedEnglishMediumInstitutions(db: Db, seedDir: string) {
  const jsonPath = `${seedDir}/english_medium_institutions.json`;
  if (!existsSync(jsonPath)) return 0;
  const rows = JSON.parse(readFileSync(jsonPath, 'utf8')) as Array<{
    name: string; district: string; area: string; institutionType: string;
    isCollege: boolean; isSchool: boolean; boardType: string;
    isCambridge: boolean; isEdexcel: boolean; isIb: boolean;
    website: string | null; email: string | null;
  }>;
  const { rows: [{ n }] } = await db.query<any>(`SELECT count(*)::int n FROM english_medium_institutions`);
  if (n >= rows.length) return 0;

  await db.query(
    `INSERT INTO english_medium_institutions (
       name, district, area, institution_type, is_college, is_school, board_type,
       is_cambridge, is_edexcel, is_ib, website, email
     )
     SELECT * FROM UNNEST(
       $1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[], $6::boolean[],
       $7::text[], $8::boolean[], $9::boolean[], $10::boolean[], $11::text[], $12::text[]
     )
     ON CONFLICT (name, district, area) DO NOTHING`,
    [
      rows.map((r) => r.name),
      rows.map((r) => r.district),
      rows.map((r) => r.area),
      rows.map((r) => r.institutionType),
      rows.map((r) => r.isCollege),
      rows.map((r) => r.isSchool),
      rows.map((r) => r.boardType),
      rows.map((r) => r.isCambridge),
      rows.map((r) => r.isEdexcel),
      rows.map((r) => r.isIb),
      rows.map((r) => r.website),
      rows.map((r) => r.email),
    ],
  );
  return rows.length;
}

export async function seedCatalogIfEmpty(db: Db, log?: { info: (obj: unknown, msg: string) => void; error: (obj: unknown, msg: string) => void }) {
  const seedDir = fileURLToPath(new URL('../../../db/seeds', import.meta.url));
  try {
    const unis = await db.tx((q) => seedUniversities(q));
    const bdInsts = await seedEducationalInstitutions(db, seedDir);
    const emInsts = await seedEnglishMediumInstitutions(db, seedDir);
    if (unis || bdInsts || emInsts) {
      log?.info({ unis, bdInsts, emInsts }, 'catalog seed complete');
    }
  } catch (err) {
    log?.error({ err }, 'catalog seed failed');
  }
}
