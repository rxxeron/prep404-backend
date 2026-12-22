import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emitCatalogChanged } from './catalog.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { BlueprintPublished, Topics } from '../../../packages/platform/src/contracts.ts';
import { createHash } from 'node:crypto';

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
    examPatternSummary: 'Centralized university test covering English Grammar & Reading, Quantitative Math, and Essay Writing (plus Drawing for B.Arch). No negative marking.',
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
      { unitCode: 'SEPS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SEPS', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SEPS', slug: 'ete', name: 'B.Sc. in Electronic & Telecommunication Engineering (ETE)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SEPS', slug: 'cee', name: 'B.Sc. in Civil & Environmental Engineering (CEE)', track: 'engineering', trackCategory: 'engineering', credits: 149, duration: 4 },
      { unitCode: 'SEPS', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 177, duration: 5 },
      { unitCode: 'SHLS', slug: 'pharm', name: 'Bachelor of Pharmacy Professional (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 199, duration: 5 },
      { unitCode: 'SHLS', slug: 'biochem', name: 'B.Sc. in Biochemistry & Biotechnology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SHLS', slug: 'microbio', name: 'B.Sc. in Microbiology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SHLS', slug: 'env', name: 'B.S. in Environmental Science & Management', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SHSS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'SHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'SHSS', slug: 'mcj', name: 'B.S.S. in Media, Communication and Journalism', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Undergraduate Intake', applicationFee: 'BDT 1,500', applicationFeePaisa: 150000,
      venue: 'NSU Main Campus, Bashundhara R/A, Dhaka',
      notes: 'Official exam date and slot schedule published on NSU Admissions portal. Calculators prohibited.',
      sourceUrl: 'https://admissions.northsouth.edu/',
    },
  },
  {
    slug: 'brac', code: 'BRACU', name: 'BRAC University', shortName: 'BRAC University',
    campus: 'Kha 224, Bir Uttam Rafiqul Islam Avenue, Merul Badda, Dhaka 1212',
    website: 'https://www.bracu.ac.bd', admissionUrl: 'https://admissions.bracu.ac.bd',
    examFormatType: 'centralized',
    examPatternSummary: 'Modular assessment: English Language & Composition for all applicants, plus General Math, Higher Math & Physics (CSE/EEE/ECE), or Biology & Chemistry (Pharmacy/Biotech/Microbiology).',
    themeGradientHex: ['#542747', '#7A3667', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'CSE & Data Sciences (SDS)',
    units: [
      { code: 'BBS', name: 'BRAC Business School' },
      { code: 'SDS', name: 'School of Data and Sciences' },
      { code: 'SOE', name: 'BSRM School of Engineering' },
      { code: 'SHSS', name: 'School of Humanities and Social Sciences' },
      { code: 'SOL', name: 'School of Law' },
      { code: 'SLS', name: 'School of Life Sciences' },
      { code: 'SPHR', name: 'School of Pharmacy' },
      { code: 'SOAD', name: 'School of Architecture and Design' },
    ],
    programs: [
      { unitCode: 'BBS', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'SDS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 136, duration: 4 },
      { unitCode: 'SDS', slug: 'cs', name: 'B.Sc. in Computer Science (CS)', track: 'engineering', trackCategory: 'engineering', credits: 124, duration: 4 },
      { unitCode: 'SDS', slug: 'math', name: 'B.Sc. in Mathematics', track: 'science', trackCategory: 'sciences', credits: 127, duration: 4 },
      { unitCode: 'SDS', slug: 'physics', name: 'B.Sc. in Physics', track: 'science', trackCategory: 'sciences', credits: 132, duration: 4 },
      { unitCode: 'SDS', slug: 'ape', name: 'B.Sc. in Applied Physics & Electronics (APE)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SOE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 136, duration: 4 },
      { unitCode: 'SOE', slug: 'ece', name: 'B.Sc. in Electronic and Communication Engineering (ECE)', track: 'engineering', trackCategory: 'engineering', credits: 136, duration: 4 },
      { unitCode: 'SOAD', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 175, duration: 5 },
      { unitCode: 'SPHR', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm Hons)', track: 'medical', trackCategory: 'pharmacy', credits: 164, duration: 4 },
      { unitCode: 'SLS', slug: 'biotech', name: 'B.Sc. in Biotechnology', track: 'science', trackCategory: 'sciences', credits: 136, duration: 4 },
      { unitCode: 'SLS', slug: 'microbio', name: 'B.Sc. in Microbiology', track: 'science', trackCategory: 'sciences', credits: 136, duration: 4 },
      { unitCode: 'SOL', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 135, duration: 4 },
      { unitCode: 'SHSS', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'SHSS', slug: 'anthro', name: 'B.S.S. in Anthropology', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Assessment', applicationFee: 'BDT 1,500', applicationFeePaisa: 150000,
      venue: 'BRAC University Merul Badda Campus, Dhaka',
      notes: 'Official schedule published via BRAC University Admissions portal. No negative marking.',
      sourceUrl: 'https://admissions.bracu.ac.bd/',
    },
  },
  {
    slug: 'ewu', code: 'EWU', name: 'East West University', shortName: 'East West',
    campus: 'A/2, Jahurul Islam Avenue, Aftabnagar, Dhaka-1212',
    website: 'https://www.ewubd.edu', admissionUrl: 'https://admission.ewubd.edu',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'Faculty-wide exams separated by Sciences & Engineering (English, Higher Math, Physics/Chem/Bio), Business & Economics, and Liberal Arts.',
    themeGradientHex: ['#6B1D2F', '#9E2A2B', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'Faculty of Sciences & Engineering',
    units: [
      { code: 'FBE', name: 'Faculty of Business and Economics' },
      { code: 'FSE', name: 'Faculty of Sciences and Engineering' },
      { code: 'FLASS', name: 'Faculty of Liberal Arts and Social Sciences' },
    ],
    programs: [
      { unitCode: 'FBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 123, duration: 4 },
      { unitCode: 'FBE', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'FSE', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'FSE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'FSE', slug: 'ece', name: 'B.Sc. in Electronics & Communications Engineering (ECE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'FSE', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 151, duration: 4 },
      { unitCode: 'FSE', slug: 'ds', name: 'B.Sc. in Data Science & Analytics', track: 'engineering', trackCategory: 'engineering', credits: 136, duration: 4 },
      { unitCode: 'FSE', slug: 'geb', name: 'B.Sc. in Genetic Engineering & Biotechnology (GEB)', track: 'science', trackCategory: 'sciences', credits: 136, duration: 4 },
      { unitCode: 'FSE', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 158, duration: 4 },
      { unitCode: 'FLASS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'FLASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 123, duration: 4 },
      { unitCode: 'FLASS', slug: 'soc', name: 'B.S.S. in Sociology', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'FLASS', slug: 'islm', name: 'B.S.S. in Information Studies and Library Management', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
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
    examPatternSummary: 'Faculty-wide Engineering MCQ exam covering Higher Math, Physics, Chemistry & English (plus Drawing for Architecture).',
    themeGradientHex: ['#0D3B2E', '#1B6B52', '#FFD166'], accentColorHex: '#10B981', defaultDepartmentLabel: 'Faculty of Engineering (FET)',
    units: [
      { code: 'FET', name: 'Faculty of Engineering' },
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
    examPatternSummary: 'Faculty-wide exams for FST & Engineering (Verbal, Quantitative Math, Physics & Essay; no calculator), Business (FBA), and Arts & Social Sciences (FASS).',
    themeGradientHex: ['#003865', '#1A5F7A', '#FF7A36'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'Science & Technology (FST)',
    units: [
      { code: 'FST', name: 'Faculty of Science & Technology' },
      { code: 'FE', name: 'Faculty of Engineering' },
      { code: 'FBA', name: 'Faculty of Business Administration' },
      { code: 'FASS', name: 'Faculty of Arts & Social Sciences' },
    ],
    programs: [
      { unitCode: 'FST', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 148, duration: 4 },
      { unitCode: 'FST', slug: 'cis', name: 'B.Sc. in Computer Information Systems (CIS)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'FST', slug: 'ds', name: 'B.Sc. in Data Science', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'FE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'FE', slug: 'coe', name: 'B.Sc. in Computer Engineering (CoE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'FE', slug: 'ipe', name: 'B.Sc. in Industrial & Production Engineering (IPE)', track: 'engineering', trackCategory: 'engineering', credits: 144, duration: 4 },
      { unitCode: 'FE', slug: 'arch', name: 'Bachelor of Architecture (B.Arch)', track: 'engineering', trackCategory: 'architecture', credits: 180, duration: 5 },
      { unitCode: 'FBA', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 130, duration: 4 },
      { unitCode: 'FASS', slug: 'econ', name: 'B.S.S. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'FASS', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'FASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'FASS', slug: 'mmc', name: 'B.A. in Media & Mass Communication (MMC)', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
    ],
    cycle: {
      label: 'Spring 2027', season: 'Spring', academicYear: 2027,
      slotTitle: 'Spring 2027 Admission Test', applicationFee: 'BDT 1,000', applicationFeePaisa: 100000,
      venue: 'AIUB Campus, Kuratoli, Khilkhet, Dhaka',
      notes: 'Refer to admission.aiub.edu for official slot dates. Calculators prohibited.',
      sourceUrl: 'https://admission.aiub.edu/',
    },
  },
  {
    slug: 'uiu', code: 'UIU', name: 'United International University', shortName: 'UIU',
    campus: 'United City, Madani Avenue, Badda, Dhaka 1212',
    website: 'https://www.uiu.ac.bd', admissionUrl: 'https://admission.uiu.ac.bd',
    examFormatType: 'faculty_wide',
    examPatternSummary: 'School-wide examinations for Science & Engineering (English, General & Higher Math), Business & Economics, and Life Sciences (Chemistry & Biology).',
    themeGradientHex: ['#993300', '#CC5500', '#FFD166'], accentColorHex: '#FF7A36', defaultDepartmentLabel: 'School of Science & Engineering',
    units: [
      { code: 'SOSE', name: 'School of Science and Engineering' },
      { code: 'SOBE', name: 'School of Business and Economics' },
      { code: 'SOLS', name: 'School of Life Sciences' },
      { code: 'SOHSS', name: 'School of Humanities and Social Sciences' },
    ],
    programs: [
      { unitCode: 'SOSE', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 138, duration: 4 },
      { unitCode: 'SOSE', slug: 'ds', name: 'B.Sc. in Data Science (DS)', track: 'engineering', trackCategory: 'engineering', credits: 138, duration: 4 },
      { unitCode: 'SOSE', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SOSE', slug: 'ce', name: 'B.Sc. in Civil Engineering (CE)', track: 'engineering', trackCategory: 'engineering', credits: 150, duration: 4 },
      { unitCode: 'SOBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 126, duration: 4 },
      { unitCode: 'SOBE', slug: 'bba-ais', name: 'BBA in Accounting & Information Systems (AIS)', track: 'business', trackCategory: 'business', credits: 126, duration: 4 },
      { unitCode: 'SOBE', slug: 'econ', name: 'B.Sc. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SOLS', slug: 'pharm', name: 'Bachelor of Pharmacy (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'SOLS', slug: 'bge', name: 'B.Sc. in Biotechnology & Genetic Engineering (BGE)', track: 'science', trackCategory: 'sciences', credits: 136, duration: 4 },
      { unitCode: 'SOHSS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'SOHSS', slug: 'eds', name: 'B.S.S. in Environment & Development Studies', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'SOHSS', slug: 'msj', name: 'B.S.S. in Media Studies & Journalism', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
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
    examPatternSummary: 'Department-wise admission tests tailored per CSE/EEE/CE, Pharmacy, Architecture, BBA, Law & English. No negative marking.',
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
    examPatternSummary: 'Centralized admission test evaluating English, Quantitative Math, and SETS Science/Engineering proficiency where applicable.',
    themeGradientHex: ['#1E293B', '#334155', '#3B82F6'], accentColorHex: '#3B82F6', defaultDepartmentLabel: 'School of Engineering (SETS)',
    units: [
      { code: 'SETS', name: 'School of Engineering, Technology & Sciences' },
      { code: 'SBE', name: 'School of Business and Entrepreneurship' },
      { code: 'SPPH', name: 'School of Pharmacy and Public Health' },
      { code: 'SELS', name: 'School of Environment and Life Sciences' },
      { code: 'SLASS', name: 'School of Liberal Arts and Social Sciences' },
      { code: 'SOL', name: 'School of Law' },
    ],
    programs: [
      { unitCode: 'SETS', slug: 'cse', name: 'B.Sc. in Computer Science & Engineering (CSE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SETS', slug: 'cs', name: 'B.Sc. in Computer Science (CS)', track: 'engineering', trackCategory: 'engineering', credits: 130, duration: 4 },
      { unitCode: 'SETS', slug: 'eee', name: 'B.Sc. in Electrical & Electronic Engineering (EEE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SETS', slug: 'ete', name: 'B.Sc. in Electronic & Telecommunication Engineering (ETE)', track: 'engineering', trackCategory: 'engineering', credits: 140, duration: 4 },
      { unitCode: 'SBE', slug: 'bba', name: 'Bachelor of Business Administration (BBA)', track: 'business', trackCategory: 'business', credits: 124, duration: 4 },
      { unitCode: 'SBE', slug: 'econ', name: 'B.Sc. in Economics', track: 'business', trackCategory: 'business', credits: 120, duration: 4 },
      { unitCode: 'SPPH', slug: 'pharm', name: 'Bachelor of Pharmacy Professional (B.Pharm)', track: 'medical', trackCategory: 'pharmacy', credits: 160, duration: 4 },
      { unitCode: 'SELS', slug: 'env', name: 'B.Sc. in Environmental Science & Management', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SELS', slug: 'biochem', name: 'B.Sc. in Biochemistry & Biotechnology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SELS', slug: 'microbio', name: 'B.Sc. in Microbiology', track: 'science', trackCategory: 'sciences', credits: 130, duration: 4 },
      { unitCode: 'SOL', slug: 'llb', name: 'Bachelor of Laws (LL.B. Hons)', track: 'law', trackCategory: 'law', credits: 130, duration: 4 },
      { unitCode: 'SLASS', slug: 'eng', name: 'B.A. in English', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
      { unitCode: 'SLASS', slug: 'media', name: 'B.S.S. in Media and Communication', track: 'arts', trackCategory: 'humanities', credits: 120, duration: 4 },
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

const CURRICULUM: Array<{
  code: string;
  name: string;
  chapters: Array<{
    code: string;
    name: string;
    nameBn?: string;
    paper?: 1 | 2;
    chapterNumber?: number;
    topics: Array<{ code: string; name: string; nameBn?: string }>;
  }>;
}> = [
  {
    code: 'english',
    name: 'English',
    chapters: [
      {
        code: 'parts_of_speech_usage',
        name: 'Parts of Speech & Word Usage',
        nameBn: 'Parts of Speech ও শব্দ ব্যবহার',
        chapterNumber: 1,
        topics: [
          { code: 'noun_pronoun_determiner', name: 'Nouns, Pronouns, Articles & Determiners' },
          { code: 'adjective_adverb_degree', name: 'Adjectives, Adverbs & Comparison' },
          { code: 'prepositions', name: 'Prepositions & Appropriate Prepositions' },
          { code: 'conjunctions_connectors', name: 'Conjunctions & Sentence Connectors' },
        ],
      },
      {
        code: 'grammar_and_syntax',
        name: 'Verbs, Tense, Syntax & Transformation',
        nameBn: 'ক্রিয়া, কাল ও বাক্য গঠন',
        chapterNumber: 2,
        topics: [
          { code: 'grammar_and_usage', name: 'Subject-Verb Agreement, Right Form of Verbs & Usage' },
          { code: 'tense_modals_conditionals', name: 'Tense, Modals, Subjunctive & Conditionals' },
          { code: 'voice_narration_clauses', name: 'Voice, Narration, Clauses & Transformation' },
          { code: 'error_detection_correction', name: 'Sentence Correction & TOEFL/IBA Error Detection' },
        ],
      },
      {
        code: 'vocabulary_and_idioms',
        name: 'Vocabulary, Idioms, Group Verbs & Translation',
        nameBn: 'শব্দভাণ্ডার, বাগধারা ও অনুবাদ',
        chapterNumber: 3,
        topics: [
          { code: 'vocabulary_idioms', name: 'Synonyms, Antonyms & Contextual Vocabulary' },
          { code: 'idioms_phrases_proverbs', name: 'Idioms, Phrases & Proverbs' },
          { code: 'group_verbs_spelling', name: 'Group Verbs, One-Word Substitution & Spelling' },
          { code: 'translation_analogy', name: 'Bangla-English Translation & Verbal Analogy' },
        ],
      },
      {
        code: 'comprehension_and_cloze',
        name: 'Reading Comprehension, Cloze & Writing',
        nameBn: 'বোধগম্যতা, শূন্যস্থান ও রচনা',
        chapterNumber: 4,
        topics: [
          { code: 'reading_comprehension', name: 'Reading Comprehension & Inference' },
          { code: 'cloze_test', name: 'Cloze Test & Fill in the Blanks' },
          { code: 'essay_composition', name: 'Essay, Paragraph & Admission Written Composition' },
        ],
      },
    ],
  },
  {
    code: 'general_mathematics',
    name: 'General Mathematics & Quantitative',
    chapters: [
      {
        code: 'quantitative_arithmetic',
        name: 'Arithmetic, Ratios, Percentages & Word Problems',
        nameBn: 'পাটিগণিত, শতকরা ও অনুপাত',
        chapterNumber: 1,
        topics: [
          { code: 'number_theory_fractions', name: 'Number Properties, LCM/HCF, Fractions & Averages' },
          { code: 'arithmetic', name: 'Percentage, Profit/Loss, Interest, Ratio & Work/Time/Speed' },
        ],
      },
      {
        code: 'quantitative_algebra',
        name: 'Algebra, Equations & Inequalities',
        nameBn: 'বীজগণিত, সমীকরণ ও অসমতা',
        chapterNumber: 2,
        topics: [
          { code: 'algebra', name: 'Linear/Quadratic Equations, Exponents, Logs & Polynomials' },
          { code: 'sequences_functions', name: 'Progressions, Functions, Age & Mixture Problems' },
          { code: 'sets_and_probability', name: 'Sets, Venn Diagrams, Counting & Probability' },
        ],
      },
      {
        code: 'geometry_and_trig',
        name: 'Geometry, Mensuration & Trigonometry',
        nameBn: 'জ্যামিতি, পরিমিতি ও ত্রিকোণমিতি',
        chapterNumber: 3,
        topics: [
          { code: 'geometry', name: 'Lines, Angles, Triangles, Circles & Polygons' },
          { code: 'mensuration_coordinate', name: 'Area, Volume, Surface Area & Basic Coordinate Geometry' },
          { code: 'trigonometry', name: 'Trigonometric Ratios, Heights & Distances' },
        ],
      },
    ],
  },
  {
    code: 'higher_mathematics',
    name: 'Higher Mathematics',
    chapters: [
      { code: 'hm1_matrices_determinants', name: 'Ch 1: Matrices and Determinants', nameBn: 'অধ্যায় ১: ম্যাট্রিক্স ও নির্ণায়ক', paper: 1, chapterNumber: 1, topics: [
        { code: 'linear_algebra', name: 'Matrices' },
        { code: 'hm1_inverse_matrix', name: 'Inverse Matrix' },
        { code: 'hm1_determinants_cramer', name: 'Determinants' },
      ] },
      { code: 'hm1_vectors', name: 'Ch 2: Vectors', nameBn: 'অধ্যায় ২: ভেক্টর', paper: 1, chapterNumber: 2, topics: [
        { code: 'vectors', name: 'Vector Algebra' },
        { code: 'hm1_vectors_products', name: 'Dot Product' },
        { code: 'hm1_vectors_cross', name: 'Cross Product' },
      ] },
      { code: 'hm1_straight_lines_circles', name: 'Ch 3: Straight Lines', nameBn: 'অধ্যায় ৩: সরলরেখা', paper: 1, chapterNumber: 3, topics: [
        { code: 'coordinate_geometry', name: 'Coordinates & Distance' },
        { code: 'hm1_locus', name: 'Locus' },
        { code: 'hm1_line_equations', name: 'Straight Line Equations' },
      ] },
      { code: 'hm1_circles', name: 'Ch 4: Circles', nameBn: 'অধ্যায় ৪: বৃত্ত', paper: 1, chapterNumber: 4, topics: [
        { code: 'circles_2d', name: 'Circle Equations' },
        { code: 'hm1_circle_tangents', name: 'Tangents & Normals' },
        { code: 'hm1_circle_chords', name: 'Chords' },
      ] },
      { code: 'hm1_permutations_trigonometry', name: 'Ch 5: Permutations and Combinations', nameBn: 'অধ্যায় ৫: বিন্যাস ও সমাবেশ', paper: 1, chapterNumber: 5, topics: [
        { code: 'permutations_combinations', name: 'Permutations' },
        { code: 'hm1_combinations', name: 'Combinations' },
      ] },
      { code: 'hm1_trig_ratios', name: 'Ch 6: Trigonometric Ratios', nameBn: 'অধ্যায় ৬: ত্রিকোণমিতিক অনুপাত', paper: 1, chapterNumber: 6, topics: [{ code: 'hm1_trig_ratios_core', name: 'Radian & Arc Length' }] },
      { code: 'hm1_associated_angles', name: 'Ch 7: Trigonometric Ratios of Associated Angles', nameBn: 'অধ্যায় ৭: সংযুক্ত কোণের ত্রিকোণমিতিক অনুপাত', paper: 1, chapterNumber: 7, topics: [
        { code: 'hm_trigonometry', name: 'Associated Angles' },
        { code: 'hm1_multiple_angles', name: 'Multiple Angles' },
        { code: 'hm1_triangle_laws', name: 'Properties of Triangles' },
      ] },
      { code: 'hm1_functions_graphs', name: 'Ch 8: Functions and Graphs', nameBn: 'অধ্যায় ৮: ফাংশন ও ফাংশনের লেখচিত্র', paper: 1, chapterNumber: 8, topics: [
        { code: 'functions_graphs', name: 'Domain & Range' },
        { code: 'hm1_inverse_functions', name: 'Inverse Functions' },
      ] },
      { code: 'hm1_calculus', name: 'Ch 9: Differentiation', nameBn: 'অধ্যায় ৯: অন্তরীকরণ', paper: 1, chapterNumber: 9, topics: [
        { code: 'limits_differentiation', name: 'Limits' },
        { code: 'hm1_derivatives_maxima', name: 'Derivatives' },
        { code: 'hm1_maxima_minima', name: 'Maxima & Minima' },
      ] },
      { code: 'hm1_integration', name: 'Ch 10: Integration', nameBn: 'অধ্যায় ১০: যোগজীকরণ', paper: 1, chapterNumber: 10, topics: [
        { code: 'calculus', name: 'Indefinite Integrals' },
        { code: 'hm1_definite_area', name: 'Definite Integrals' },
        { code: 'hm1_area_curves', name: 'Area Under Curves' },
      ] },
      { code: 'hm2_complex_polynomials', name: 'Ch 1: Real Numbers and Inequalities', nameBn: 'অধ্যায় ১: বাস্তব সংখ্যা ও অসমতা', paper: 2, chapterNumber: 1, topics: [
        { code: 'real_numbers_inequalities', name: 'Inequalities' },
        { code: 'hm2_absolute_value', name: 'Absolute Value' },
      ] },
      { code: 'hm2_linear_programming', name: 'Ch 2: Linear Programming', nameBn: 'অধ্যায় ২: যোগাশ্রয়ী প্রোগ্রাম', paper: 2, chapterNumber: 2, topics: [{ code: 'hm2_linear_prog_core', name: 'Linear Programming' }] },
      { code: 'hm2_complex_numbers', name: 'Ch 3: Complex Numbers', nameBn: 'অধ্যায় ৩: জটিল সংখ্যা', paper: 2, chapterNumber: 3, topics: [
        { code: 'complex_numbers', name: 'Modulus & Argument' },
        { code: 'hm2_roots_unity', name: 'Roots of Unity' },
      ] },
      { code: 'hm2_polynomials', name: 'Ch 4: Polynomials and Polynomial Equations', nameBn: 'অধ্যায় ৪: বহুপদী ও বহুপদী সমীকরণ', paper: 2, chapterNumber: 4, topics: [
        { code: 'polynomials_complex', name: 'Quadratic Equations' },
        { code: 'hm2_cubic_roots', name: 'Polynomial Roots' },
      ] },
      { code: 'hm2_binomial_expansion', name: 'Ch 5: Binomial Expansion', nameBn: 'অধ্যায় ৫: দ্বিপদী বিস্তৃতি', paper: 2, chapterNumber: 5, topics: [{ code: 'hm2_binomial_core', name: 'Binomial Expansion' }] },
      { code: 'hm2_conics_inverse_trig', name: 'Ch 6: Conics', nameBn: 'অধ্যায় ৬: কনিক', paper: 2, chapterNumber: 6, topics: [
        { code: 'conics', name: 'Parabola' },
        { code: 'hm2_ellipse_hyperbola', name: 'Ellipse' },
        { code: 'hm2_hyperbola', name: 'Hyperbola' },
      ] },
      { code: 'hm2_inverse_trig', name: 'Ch 7: Inverse Trigonometric Functions and Equations', nameBn: 'অধ্যায় ৭: বিপরীত ত্রিকোণমিতিক ফাংশন ও সমীকরণ', paper: 2, chapterNumber: 7, topics: [{ code: 'inverse_trigonometry', name: 'Inverse Trigonometry' }] },
      { code: 'hm2_mechanics_probability', name: 'Ch 8: Statics', nameBn: 'অধ্যায় ৮: স্থিতিবিদ্যা', paper: 2, chapterNumber: 8, topics: [{ code: 'statics_dynamics', name: 'Equilibrium of Forces' }] },
      { code: 'hm2_plane_motion', name: 'Ch 9: Motion of a Particle in a Plane', nameBn: 'অধ্যায় ৯: সমতলে বস্তুকণার গতি', paper: 2, chapterNumber: 9, topics: [{ code: 'hm2_plane_motion_core', name: 'Motion in a Plane' }] },
      { code: 'hm2_probability', name: 'Ch 10: Measures of Dispersion and Probability', nameBn: 'অধ্যায় ১০: বিস্তার পরিমাপ ও সম্ভাবনা', paper: 2, chapterNumber: 10, topics: [
        { code: 'hm_probability', name: 'Probability' },
        { code: 'hm2_dispersion', name: 'Measures of Dispersion' },
      ] },
    ],
  },
  {
    code: 'physics',
    name: 'Physics',
    chapters: [
      { code: 'phys1_measurement_vectors', name: 'Ch 1: Physical World and Measurement', nameBn: 'অধ্যায় ১: ভৌত জগৎ ও পরিমাপ', paper: 1, chapterNumber: 1, topics: [
        { code: 'measurement_units_vectors', name: 'Units & Dimensions' },
        { code: 'phys1_instruments_errors', name: 'Measuring Instruments' },
        { code: 'phys1_error_analysis', name: 'Error Analysis' },
      ] },
      { code: 'phys1_vectors', name: 'Ch 2: Vectors', nameBn: 'অধ্যায় ২: ভেক্টর', paper: 1, chapterNumber: 2, topics: [
        { code: 'phys1_vectors_core', name: 'Vector Addition' },
        { code: 'phys1_vectors_products', name: 'Dot Product' },
        { code: 'phys1_vectors_cross', name: 'Cross Product' },
        { code: 'phys1_vectors_calculus', name: 'Vector Calculus' },
      ] },
      { code: 'phys1_mechanics_gravitation', name: 'Ch 3: Dynamics', nameBn: 'অধ্যায় ৩: গতিবিদ্যা', paper: 1, chapterNumber: 3, topics: [
        { code: 'kinematics_dynamics', name: 'Linear Motion' },
        { code: 'phys1_projectiles', name: 'Projectile Motion' },
      ] },
      { code: 'phys1_newtonian_mechanics', name: 'Ch 4: Newtonian Mechanics', nameBn: 'অধ্যায় ৪: নিউটনীয় বলবিদ্যা', paper: 1, chapterNumber: 4, topics: [
        { code: 'phys1_newtonian_core', name: 'Newton’s Laws' },
        { code: 'phys1_momentum_friction', name: 'Momentum & Friction' },
        { code: 'phys1_rotational_torque', name: 'Torque & Moment of Inertia' },
        { code: 'phys1_centripetal', name: 'Centripetal Force' },
      ] },
      { code: 'phys1_work_energy_power', name: 'Ch 5: Work, Energy and Power', nameBn: 'অধ্যায় ৫: কাজ, শক্তি ও ক্ষমতা', paper: 1, chapterNumber: 5, topics: [
        { code: 'mechanics', name: 'Work' },
        { code: 'phys1_kinetic_potential', name: 'Kinetic & Potential Energy' },
        { code: 'phys1_power_efficiency', name: 'Power & Efficiency' },
      ] },
      { code: 'phys1_gravitation', name: 'Ch 6: Gravitation and Gravity', nameBn: 'অধ্যায় ৬: মহাকর্ষ ও অভিকর্ষ', paper: 1, chapterNumber: 6, topics: [
        { code: 'phys1_gravitation_core', name: 'Gravitation Law' },
        { code: 'phys1_satellites_escape', name: 'Escape Velocity' },
        { code: 'phys1_satellites', name: 'Satellites & Orbits' },
      ] },
      { code: 'phys1_matter_waves_gas', name: 'Ch 7: Structural Properties of Matter', nameBn: 'অধ্যায় ৭: পদার্থের গাঠনিক ধর্ম', paper: 1, chapterNumber: 7, topics: [
        { code: 'fluids_and_matter', name: 'Elasticity' },
        { code: 'phys1_surface_viscosity', name: 'Surface Tension' },
        { code: 'phys1_viscosity', name: 'Viscosity' },
      ] },
      { code: 'phys1_periodic_motion', name: 'Ch 8: Periodic Motion', nameBn: 'অধ্যায় ৮: পর্যায়বৃত্ত গতি', paper: 1, chapterNumber: 8, topics: [
        { code: 'phys1_periodic_motion_core', name: 'Simple Harmonic Motion' },
        { code: 'phys1_pendulum_spring', name: 'Simple Pendulum' },
        { code: 'phys1_spring_oscillation', name: 'Spring Oscillations' },
      ] },
      { code: 'phys1_waves', name: 'Ch 9: Waves', nameBn: 'অধ্যায় ৯: তরঙ্গ', paper: 1, chapterNumber: 9, topics: [
        { code: 'waves_shm_gas', name: 'Progressive Waves' },
        { code: 'phys1_standing_waves', name: 'Standing Waves' },
        { code: 'phys1_sound_doppler', name: 'Sound & Decibel' },
        { code: 'phys1_beats_doppler', name: 'Beats & Doppler Effect' },
      ] },
      { code: 'phys1_ideal_gas', name: 'Ch 10: Ideal Gas and Kinetic Theory of Gases', nameBn: 'অধ্যায় ১০: আদর্শ গ্যাস ও গ্যাসের গতিতত্ত্ব', paper: 1, chapterNumber: 10, topics: [
        { code: 'phys1_ideal_gas_core', name: 'Ideal Gas Laws' },
        { code: 'phys1_rms_kinetic', name: 'RMS Velocity' },
        { code: 'phys1_humidity_dew', name: 'Humidity & Dew Point' },
      ] },
      { code: 'phys2_thermodynamics', name: 'Ch 1: Thermodynamics', nameBn: 'অধ্যায় ১: তাপগতিবিদ্যা', paper: 2, chapterNumber: 1, topics: [
        { code: 'thermodynamics', name: 'First Law of Thermodynamics' },
        { code: 'phys2_isothermal_adiabatic', name: 'Isothermal & Adiabatic' },
        { code: 'phys2_carnot_entropy', name: 'Carnot Engine' },
        { code: 'phys2_entropy', name: 'Entropy' },
      ] },
      { code: 'phys2_electricity_magnetism', name: 'Ch 2: Static Electricity', nameBn: 'অধ্যায় ২: স্থির তড়িৎ', paper: 2, chapterNumber: 2, topics: [
        { code: 'electrostatics_capacitors', name: 'Coulomb’s Law & Field' },
        { code: 'phys2_electric_potential', name: 'Electric Potential' },
        { code: 'phys2_capacitors_gauss', name: 'Capacitors' },
      ] },
      { code: 'phys2_current_electricity', name: 'Ch 3: Current Electricity', nameBn: 'অধ্যায় ৩: চল তড়িৎ', paper: 2, chapterNumber: 3, topics: [
        { code: 'electricity', name: 'Ohm’s Law & Resistance' },
        { code: 'phys2_kirchhoff_bridges', name: 'Kirchhoff & Bridges' },
        { code: 'phys2_ammeter_voltmeter', name: 'Shunt, Ammeter & Voltmeter' },
      ] },
      { code: 'phys2_magnetism', name: 'Ch 4: Magnetic Effects of Current and Magnetism', nameBn: 'অধ্যায় ৪: তড়িৎ প্রবাহের চৌম্বক ক্রিয়া ও চুম্বকত্ব', paper: 2, chapterNumber: 4, topics: [
        { code: 'phys2_magnetism_core', name: 'Magnetic Field & Lorentz Force' },
        { code: 'phys2_earth_magnetism', name: 'Earth’s Magnetism' },
      ] },
      { code: 'phys2_em_induction', name: 'Ch 5: Electromagnetic Induction and Alternating Current', nameBn: 'অধ্যায় ৫: তড়িৎ চৌম্বক আবেশ ও পরিবর্তী প্রবাহ', paper: 2, chapterNumber: 5, topics: [
        { code: 'phys2_em_induction_core', name: 'Faraday’s & Lenz’s Law' },
        { code: 'phys2_ac_transformers', name: 'Alternating Current' },
        { code: 'phys2_transformers', name: 'Transformers' },
      ] },
      { code: 'phys2_optics', name: 'Ch 6: Geometrical Optics', nameBn: 'অধ্যায় ৬: জ্যামিতিক আলোকবিজ্ঞান', paper: 2, chapterNumber: 6, topics: [
        { code: 'optics', name: 'Reflection & Refraction' },
        { code: 'phys2_lenses_prisms', name: 'Lenses' },
        { code: 'phys2_prisms_instruments', name: 'Prisms & Instruments' },
      ] },
      { code: 'phys2_physical_optics', name: 'Ch 7: Physical Optics', nameBn: 'অধ্যায় ৭: ভৌত আলোকবিজ্ঞান', paper: 2, chapterNumber: 7, topics: [
        { code: 'phys2_physical_optics_core', name: 'Interference' },
        { code: 'phys2_diffraction_polar', name: 'Diffraction' },
        { code: 'phys2_polarization', name: 'Polarization' },
      ] },
      { code: 'phys2_modern_semiconductors', name: 'Ch 8: Introduction to Modern Physics', nameBn: 'অধ্যায় ৮: আধুনিক পদার্থবিজ্ঞানের সূচনা', paper: 2, chapterNumber: 8, topics: [
        { code: 'modern_physics', name: 'Special Relativity' },
        { code: 'phys2_photoelectric_compton', name: 'Photoelectric Effect' },
        { code: 'phys2_compton_debroglie', name: 'Compton & De Broglie' },
      ] },
      { code: 'phys2_atomic_nuclear', name: 'Ch 9: Atomic Model and Nuclear Physics', nameBn: 'অধ্যায় ৯: পরমাণুর মডেল ও নিউক্লিয়ার পদার্থবিজ্ঞান', paper: 2, chapterNumber: 9, topics: [
        { code: 'phys2_atomic_nuclear_core', name: 'Bohr Atomic Model' },
        { code: 'phys2_radioactivity_nuclear', name: 'Radioactivity & Half-Life' },
        { code: 'phys2_nuclear_reactions', name: 'Nuclear Reactions' },
      ] },
      { code: 'phys2_semiconductors', name: 'Ch 10: Semiconductor and Electronics', nameBn: 'অধ্যায় ১০: সেমিকন্ডাক্টর ও ইলেকট্রনিক্স', paper: 2, chapterNumber: 10, topics: [
        { code: 'semiconductors_electronics', name: 'Diodes & Rectifiers' },
        { code: 'phys2_transistors_logic', name: 'Transistors' },
        { code: 'phys2_logic_gates', name: 'Logic Gates' },
      ] },
      { code: 'phys2_astronomy', name: 'Ch 11: Astronomy', nameBn: 'অধ্যায় ১১: জ্যোতির্বিজ্ঞান', paper: 2, chapterNumber: 11, topics: [{ code: 'phys2_astronomy_core', name: 'Stars & Cosmology' }] },
    ],
  },
  {
    code: 'chemistry',
    name: 'Chemistry',
    chapters: [
      { code: 'chem1_qualitative_bonding', name: 'Ch 1: Safe Use of Laboratory', nameBn: 'অধ্যায় ১: ল্যাবরেটরির নিরাপদ ব্যবহার', paper: 1, chapterNumber: 1, topics: [{ code: 'chem1_lab_safety_core', name: 'Lab Apparatus & Safety' }] },
      { code: 'chem1_qualitative', name: 'Ch 2: Qualitative Chemistry', nameBn: 'অধ্যায় ২: গুণগত রসায়ন', paper: 1, chapterNumber: 2, topics: [
        { code: 'atomic_structure', name: 'Atomic Models' },
        { code: 'chem1_quantum_orbitals', name: 'Quantum Numbers' },
        { code: 'qualitative_analysis', name: 'Solubility Product (Ksp)' },
        { code: 'chem1_ion_chromatography', name: 'Ion Detection & Chromatography' },
      ] },
      { code: 'chem1_periodic_bonding', name: 'Ch 3: Periodic Properties and Chemical Bonding', nameBn: 'অধ্যায় ৩: মৌলের পর্যায়বৃত্ত ধর্ম ও রাসায়নিক বন্ধন', paper: 1, chapterNumber: 3, topics: [
        { code: 'periodic_bonding', name: 'Periodic Trends' },
        { code: 'chem1_hybridization_vsepr', name: 'Hybridization' },
        { code: 'chem1_chemical_bonds', name: 'Chemical Bonds' },
      ] },
      { code: 'chem1_chemical_changes', name: 'Ch 4: Chemical Changes', nameBn: 'অধ্যায় ৪: রাসায়নিক পরিবর্তন', paper: 1, chapterNumber: 4, topics: [
        { code: 'chemical_equilibrium', name: 'Chemical Equilibrium' },
        { code: 'chem1_ph_buffers', name: 'pH & Buffers' },
        { code: 'chem1_thermochemistry', name: 'Thermochemistry' },
      ] },
      { code: 'chem1_vocational', name: 'Ch 5: Vocational Chemistry', nameBn: 'অধ্যায় ৫: কর্মমুখী রসায়ন', paper: 1, chapterNumber: 5, topics: [
        { code: 'chem1_vocational_core', name: 'Food Preservation' },
        { code: 'chem1_colloids_toiletries', name: 'Colloids & Toiletries' },
      ] },
      { code: 'chem2_environmental', name: 'Ch 1: Environmental Chemistry', nameBn: 'অধ্যায় ১: পরিবেশ রসায়ন', paper: 2, chapterNumber: 1, topics: [
        { code: 'environmental_chemistry', name: 'Gas Laws' },
        { code: 'chem2_acid_base_water', name: 'Acid-Base Theories' },
        { code: 'chem2_water_atmosphere', name: 'Water & Atmosphere' },
      ] },
      { code: 'chem2_organic', name: 'Ch 2: Organic Chemistry', nameBn: 'অধ্যায় ২: জৈব রসায়ন', paper: 2, chapterNumber: 2, topics: [
        { code: 'organic_hydrocarbons', name: 'Hydrocarbons & Isomerism' },
        { code: 'chem2_aromatic_benzene', name: 'Benzene & Aromatics' },
        { code: 'organic_chemistry', name: 'Alcohols & Phenols' },
        { code: 'chem2_carbonyls', name: 'Aldehydes & Ketones' },
        { code: 'chem2_acids_amines', name: 'Carboxylic Acids & Amines' },
        { code: 'chem2_polymers', name: 'Polymers' },
      ] },
      { code: 'chem2_quantitative_electrochem', name: 'Ch 3: Quantitative Chemistry', nameBn: 'অধ্যায় ৩: পরিমাণগত রসায়ন', paper: 2, chapterNumber: 3, topics: [
        { code: 'quantitative_stoichiometry', name: 'Molarity & Stoichiometry' },
        { code: 'chem2_titrations', name: 'Titrations' },
        { code: 'chem2_redox_beer', name: 'Redox & Beer-Lambert' },
      ] },
      { code: 'chem2_electrochemistry', name: 'Ch 4: Electrochemistry', nameBn: 'অধ্যায় ৪: তড়িৎ রসায়ন', paper: 2, chapterNumber: 4, topics: [
        { code: 'redox_electrochem', name: 'Faraday’s Laws' },
        { code: 'chem2_nernst_cells', name: 'Nernst Equation & Cells' },
      ] },
      { code: 'chem2_economic', name: 'Ch 5: Economic Chemistry', nameBn: 'অধ্যায় ৫: অর্থনৈতিক রসায়ন', paper: 2, chapterNumber: 5, topics: [
        { code: 'chem2_economic_core', name: 'Coal & Natural Gas' },
        { code: 'chem2_cement_ceramics', name: 'Cement, Glass & Paper' },
      ] },
    ],
  },
  {
    code: 'biology',
    name: 'Biology',
    chapters: [
      { code: 'bio1_cell_microorganisms', name: 'Ch 1: Cell and its Structure', nameBn: 'অধ্যায় ১: কোষ ও এর গঠন', paper: 1, chapterNumber: 1, topics: [
        { code: 'cell_biology', name: 'Cell Organelles' },
        { code: 'bio1_dna_rna_protein', name: 'DNA & RNA' },
      ] },
      { code: 'bio1_cell_division', name: 'Ch 2: Cell Division', nameBn: 'অধ্যায় ২: কোষ বিভাজন', paper: 1, chapterNumber: 2, topics: [
        { code: 'bio1_cell_division_core', name: 'Mitosis' },
        { code: 'bio1_meiosis', name: 'Meiosis' },
      ] },
      { code: 'bio1_cell_chemistry', name: 'Ch 3: Cell Chemistry', nameBn: 'অধ্যায় ৩: কোষ রসায়ন', paper: 1, chapterNumber: 3, topics: [
        { code: 'bio1_cell_chemistry_core', name: 'Carbohydrates & Lipids' },
        { code: 'bio1_proteins_enzymes', name: 'Proteins & Enzymes' },
      ] },
      { code: 'bio1_microorganisms', name: 'Ch 4: Microorganisms', nameBn: 'অধ্যায় ৪: অণুজীব', paper: 1, chapterNumber: 4, topics: [
        { code: 'microorganisms', name: 'Viruses' },
        { code: 'bio1_bacteria', name: 'Bacteria' },
        { code: 'bio1_malaria_diseases', name: 'Malaria' },
      ] },
      { code: 'bio1_botany_taxonomy_tissue', name: 'Ch 5: Algae and Fungi', nameBn: 'অধ্যায় ৫: শৈবাল ও ছত্রাক', paper: 1, chapterNumber: 5, topics: [
        { code: 'plant_taxonomy_tissue', name: 'Algae' },
        { code: 'bio1_fungi', name: 'Fungi' },
      ] },
      { code: 'bio1_bryo_pterido', name: 'Ch 6: Bryophyta and Pteridophyta', nameBn: 'অধ্যায় ৬: ব্রায়োফাইটা ও টেরিডোফাইটা', paper: 1, chapterNumber: 6, topics: [{ code: 'bio1_bryo_pterido_core', name: 'Bryophyta & Pteridophyta' }] },
      { code: 'bio1_gymno_angio', name: 'Ch 7: Gymnosperms and Angiosperms', nameBn: 'অধ্যায় ৭: নগ্নবীজী ও আবৃতবীজী উদ্ভিদ', paper: 1, chapterNumber: 7, topics: [{ code: 'bio1_gymno_angio_core', name: 'Cycas & Floral Families' }] },
      { code: 'bio1_tissue_system', name: 'Ch 8: Tissue and Tissue System', nameBn: 'অধ্যায় ৮: টিস্যু ও টিস্যুতন্ত্র', paper: 1, chapterNumber: 8, topics: [{ code: 'bio1_tissue_system_core', name: 'Plant Tissue System' }] },
      { code: 'bio1_physiology_biotech', name: 'Ch 9: Plant Physiology', nameBn: 'অধ্যায় ৯: উদ্ভিদ শারীরতত্ত্ব', paper: 1, chapterNumber: 9, topics: [
        { code: 'botany', name: 'Photosynthesis' },
        { code: 'bio1_respiration_transpiration', name: 'Plant Respiration' },
      ] },
      { code: 'bio1_plant_reprod', name: 'Ch 10: Plant Reproduction', nameBn: 'অধ্যায় ১০: উদ্ভিদ প্রজনন', paper: 1, chapterNumber: 10, topics: [{ code: 'bio1_plant_reprod_core', name: 'Plant Reproduction' }] },
      { code: 'bio1_biotechnology', name: 'Ch 11: Biotechnology', nameBn: 'অধ্যায় ১১: জীবপ্রযুক্তি', paper: 1, chapterNumber: 11, topics: [{ code: 'bio1_biotechnology_core', name: 'Biotechnology' }] },
      { code: 'bio1_ecology', name: 'Ch 12: Environment, Distribution and Conservation', nameBn: 'অধ্যায় ১২: জীবের পরিবেশ, বিস্তার ও সংরক্ষণ', paper: 1, chapterNumber: 12, topics: [{ code: 'bio1_ecology_core', name: 'Ecology & Conservation' }] },
      { code: 'bio2_diversity_anatomy', name: 'Ch 1: Animal Diversity and Classification', nameBn: 'অধ্যায় ১: প্রাণীর বিভিন্নতা ও শ্রেণিবিন্যাস', paper: 2, chapterNumber: 1, topics: [{ code: 'animal_diversity', name: 'Animal Phyla' }] },
      { code: 'bio2_animal_intro', name: 'Ch 2: Introduction to Animals', nameBn: 'অধ্যায় ২: প্রাণীর পরিচিতি', paper: 2, chapterNumber: 2, topics: [
        { code: 'bio2_animal_intro_core', name: 'Hydra' },
        { code: 'bio2_grasshopper_rohu', name: 'Grasshopper' },
        { code: 'bio2_rohu_fish', name: 'Rohu Fish' },
      ] },
      { code: 'bio2_human_physiology', name: 'Ch 3: Digestion and Absorption', nameBn: 'অধ্যায় ৩: পরিপাক ও শোষণ', paper: 2, chapterNumber: 3, topics: [{ code: 'digestion_circulation_respiration', name: 'Digestion & Enzymes' }] },
      { code: 'bio2_blood_circulation', name: 'Ch 4: Blood and Circulation', nameBn: 'অধ্যায় ৪: রক্ত ও সঞ্চালন', paper: 2, chapterNumber: 4, topics: [
        { code: 'bio2_blood_circ_core', name: 'Blood & Clotting' },
        { code: 'bio2_heart_cardiac', name: 'Heart & Cardiac Cycle' },
      ] },
      { code: 'bio2_respiration', name: 'Ch 5: Respiration and Breathing', nameBn: 'অধ্যায় ৫: শ্বসন ও শ্বাসক্রিয়া', paper: 2, chapterNumber: 5, topics: [{ code: 'bio2_respiration_core', name: 'Lungs & Gas Transport' }] },
      { code: 'bio2_excretion', name: 'Ch 6: Wastes and Excretion', nameBn: 'অধ্যায় ৬: বর্জ্য ও নিষ্কাশন', paper: 2, chapterNumber: 6, topics: [{ code: 'bio2_excretion_core', name: 'Kidney & Nephron' }] },
      { code: 'bio2_locomotion', name: 'Ch 7: Locomotion and Organ Movement', nameBn: 'অধ্যায় ৭: চলন ও অঙ্গচালনা', paper: 2, chapterNumber: 7, topics: [
        { code: 'bio2_locomotion_core', name: 'Skeleton & Bones' },
        { code: 'bio2_muscles', name: 'Muscles & Joints' },
      ] },
      { code: 'bio2_coordination', name: 'Ch 8: Coordination and Control', nameBn: 'অধ্যায় ৮: সমন্বয় ও নিয়ন্ত্রণ', paper: 2, chapterNumber: 8, topics: [
        { code: 'human_physiology', name: 'Nervous System' },
        { code: 'bio2_endocrine_hormones', name: 'Endocrine Hormones' },
      ] },
      { code: 'bio2_human_reprod', name: 'Ch 9: Continuity of Human Life', nameBn: 'অধ্যায় ৯: মানব জীবনের ধারাবাহিকতা', paper: 2, chapterNumber: 9, topics: [{ code: 'bio2_human_reprod_core', name: 'Human Reproduction' }] },
      { code: 'bio2_immunity', name: 'Ch 10: Defense of the Human Body (Immunity)', nameBn: 'অধ্যায় ১০: মানবদেহের প্রতিরক্ষা', paper: 2, chapterNumber: 10, topics: [{ code: 'bio2_immunity_core', name: 'Immunity & Antibodies' }] },
      { code: 'bio2_genetics_evolution', name: 'Ch 11: Genetics and Evolution', nameBn: 'অধ্যায় ১১: জিনতত্ত্ব ও বিবর্তন', paper: 2, chapterNumber: 11, topics: [
        { code: 'genetics', name: 'Mendelian Genetics' },
        { code: 'bio2_evolution', name: 'Evolution' },
      ] },
      { code: 'bio2_animal_behavior', name: 'Ch 12: Animal Behavior', nameBn: 'অধ্যায় ১২: প্রাণীর আচরণ', paper: 2, chapterNumber: 12, topics: [{ code: 'bio2_animal_behavior_core', name: 'Animal Behavior' }] },
    ],
  },
  {
    code: 'analytical',
    name: 'Analytical & Critical Reasoning',
    chapters: [
      {
        code: 'analytical_critical',
        name: 'Critical Reasoning & Argument Analysis',
        nameBn: 'যৌক্তিক বিশ্লেষণ ও যুক্তিতর্ক',
        chapterNumber: 1,
        topics: [
          { code: 'critical_reasoning', name: 'Assumptions, Strengthen/Weaken, Inference & Logic' },
        ],
      },
      {
        code: 'analytical_puzzles_ds',
        name: 'Puzzles, Seating, Series & Data Sufficiency',
        nameBn: 'পাজল, ধারা ও ডেটা সাফিশিয়েন্সি',
        chapterNumber: 2,
        topics: [
          { code: 'analytical_puzzles', name: 'Seating, Ranking, Blood Relations, Patterns & Data Sufficiency' },
        ],
      },
    ],
  },
  {
    code: 'bangla',
    name: 'Bangla',
    chapters: [
      {
        code: 'bangla_literature',
        name: 'Bangla 1st Paper: Prose, Poetry & Sahopath',
        nameBn: 'বাংলা ১ম পত্র: গদ্য, পদ্য ও সহপাঠ',
        paper: 1,
        chapterNumber: 1,
        topics: [
          { code: 'bangla_prose_poetry', name: 'সাহিত্যপাঠ (গদ্য ও পদ্য) এবং সহপাঠ' },
        ],
      },
      {
        code: 'bangla_grammar',
        name: 'Bangla 2nd Paper: Grammar & Composition',
        nameBn: 'বাংলা ২য় পত্র: ব্যাকরণ ও বিরচন',
        paper: 2,
        chapterNumber: 1,
        topics: [
          { code: 'bangla_byakoron', name: 'ধ্বনি, সন্ধি, সমাস, উপসর্গ, কারক ও পদ প্রকরণ' },
          { code: 'bangla_bagdhara_shuddhi', name: 'বাগধারা, বানান শুদ্ধি, সমার্থক শব্দ ও প্রয়োগ' },
        ],
      },
    ],
  },
  {
    code: 'ict',
    name: 'Information & Communication Technology (ICT)',
    chapters: [
      { code: 'ict_systems_networking', name: 'Ch 1: ICT: World and Bangladesh Perspective', nameBn: 'অধ্যায় ১: বিশ্ব ও বাংলাদেশ প্রেক্ষিত', paper: 1, chapterNumber: 1, topics: [{ code: 'ict_networking', name: 'Global Village, VR, AI, Robotics, Biometrics & Nanotechnology' }] },
      { code: 'ict_comm_networking', name: 'Ch 2: Communication Systems and Networking', nameBn: 'অধ্যায় ২: কমিউনিকেশন সিস্টেমস ও নেটওয়ার্কিং', paper: 1, chapterNumber: 2, topics: [{ code: 'ict_comm_networking_core', name: 'Bandwidth, Fiber Optics, Wireless, Topologies & Cloud Computing' }] },
      { code: 'ict_number_logic_web_prog', name: 'Ch 3: Number Systems and Digital Devices', nameBn: 'অধ্যায় ৩: সংখ্যা পদ্ধতি ও ডিজিটাল ডিভাইস', paper: 1, chapterNumber: 3, topics: [{ code: 'ict_number_logic', name: 'Number Systems, Binary Arithmetic, Boolean Algebra & Logic Gates' }] },
      { code: 'ict_web_html', name: 'Ch 4: Introduction to Web Design and HTML', nameBn: 'অধ্যায় ৪: ওয়েব ডিজাইন পরিচিতি এবং HTML', paper: 1, chapterNumber: 4, topics: [{ code: 'ict_web_c_db', name: 'Web Architecture, IP/DNS, HTML Tags, Tables & Hyperlinks' }] },
      { code: 'ict_programming_c', name: 'Ch 5: Programming Language (C)', nameBn: 'অধ্যায় ৫: প্রোগ্রামিং ভাষা', paper: 1, chapterNumber: 5, topics: [{ code: 'ict_programming_c_core', name: 'Algorithms, Flowcharts, C Data Types, Loops, Arrays & Functions' }] },
      { code: 'ict_database_sql', name: 'Ch 6: Database Management System (SQL)', nameBn: 'অধ্যায় ৬: ডেটাবেজ ম্যানেজমেন্ট সিস্টেম', paper: 1, chapterNumber: 6, topics: [{ code: 'ict_database_sql_core', name: 'RDBMS, Primary/Foreign Keys, Normalization, SQL Queries & Encryption' }] },
    ],
  },
  {
    code: 'gk',
    name: 'General Knowledge & Affairs',
    chapters: [
      {
        code: 'gk_bangladesh',
        name: 'Bangladesh Affairs, History & Constitution',
        nameBn: 'বাংলাদেশ বিষয়াবলি ও মুক্তিযুদ্ধ',
        chapterNumber: 1,
        topics: [
          { code: 'bangladesh_affairs', name: 'Liberation War 1971, Constitution, Geography & Economy' },
        ],
      },
      {
        code: 'gk_international',
        name: 'International Affairs & Organizations',
        nameBn: 'আন্তর্জাতিক বিষয়াবলি',
        chapterNumber: 2,
        topics: [
          { code: 'international_affairs', name: 'UN, Treaties, Capitals, Currencies & Global Affairs' },
          { code: 'ict_fundamentals', name: 'Computing, Everyday Science & Technology Basics' },
        ],
      },
    ],
  },
];

const EXAM_CATEGORIES = [
  { slug: 'daily_live', name: 'Daily Live Arena', placement: 'home_hero', isRanked: true, maxAttempts: 1, sortOrder: 1 },
  { slug: 'model_test', name: 'Official Model Test', placement: 'arena', isRanked: true, maxAttempts: 3, sortOrder: 2 },
  { slug: 'uni_exam', name: 'University Past Exam', placement: 'catalog', isRanked: false, maxAttempts: 10, sortOrder: 3 },
  { slug: 'section_exam', name: 'Section & Topic Drill', placement: 'catalog', isRanked: false, maxAttempts: 20, sortOrder: 4 },
];

interface BlueprintSeed {
  code: string;
  name: string;
  institutionCode: string | null;
  unitCode: string | null;
  semester: string;
  description: string;
  requirements: Record<string, unknown>;
  questionTypes: Array<{ type: string; count?: number; marks?: number }>;
  sections: Array<{ subjectCode: string; count: number }>;
}

const BLUEPRINTS: BlueprintSeed[] = [
  {
    code: 'aiub-fst-fe', name: 'AIUB FST & Engineering Official Pattern', institutionCode: 'AIUB', unitCode: 'FST',
    semester: 'Spring 2027',
    description: 'AIUB FST & FE official structure: Verbal (English), Quantitative & Engineering (Higher Math + Physics). No calculator, no negative marking.',
    requirements: { durationMinutes: 100, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 50, marks: 100 }, { type: 'written_essay', count: 1, marks: 0 }],
    sections: [{ subjectCode: 'english', count: 25 }, { subjectCode: 'higher_mathematics', count: 15 }, { subjectCode: 'physics', count: 10 }],
  },
  {
    code: 'aiub-bba', name: 'AIUB BBA & CIS Official Pattern', institutionCode: 'AIUB', unitCode: 'FBA',
    semester: 'Spring 2027',
    description: 'AIUB Business & CIS admission pattern covering Verbal (English) and Quantitative (General Math). No negative marking.',
    requirements: { durationMinutes: 60, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 50, marks: 50 }],
    sections: [{ subjectCode: 'english', count: 25 }, { subjectCode: 'general_mathematics', count: 25 }],
  },
  {
    code: 'aiub-fass', name: 'AIUB FASS Arts & Law Official Pattern', institutionCode: 'AIUB', unitCode: 'FASS',
    semester: 'Spring 2027',
    description: 'AIUB Arts, Social Sciences & Law admission pattern emphasizing English Language & Comprehension plus Quantitative Math.',
    requirements: { durationMinutes: 60, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 45, marks: 50 }],
    sections: [{ subjectCode: 'english', count: 35 }, { subjectCode: 'general_mathematics', count: 10 }],
  },
  {
    code: 'aust-eng', name: 'AUST Engineering & Architecture Pattern', institutionCode: 'AUST', unitCode: 'FET',
    semester: 'Spring 2027',
    description: 'AUST Faculty of Engineering MCQ structure covering Higher Math, Physics, Chemistry, and English.',
    requirements: { durationMinutes: 120, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 61, marks: 100 }],
    sections: [{ subjectCode: 'higher_mathematics', count: 20 }, { subjectCode: 'physics', count: 18 }, { subjectCode: 'chemistry', count: 18 }, { subjectCode: 'english', count: 5 }],
  },
  {
    code: 'bracu-cse-eng', name: 'BRACU Engineering & Computing (CSE/EEE/ECE)', institutionCode: 'BRACU', unitCode: 'SDS',
    semester: 'Spring 2027',
    description: 'BRAC University modular admission structure for CSE, CS, EEE & ECE applicants. Includes English, General Math, Higher Math & Physics.',
    requirements: { durationMinutes: 70, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 45, marks: 45 }, { type: 'written_essay', count: 2, marks: 20 }],
    sections: [{ subjectCode: 'english', count: 20 }, { subjectCode: 'general_mathematics', count: 15 }, { subjectCode: 'higher_mathematics', count: 5 }, { subjectCode: 'physics', count: 5 }],
  },
  {
    code: 'bracu-bba', name: 'BRACU Business & Humanities (BBA/Econ/Law)', institutionCode: 'BRACU', unitCode: 'BBS',
    semester: 'Spring 2027',
    description: 'BRAC University BBA & Humanities modular MCQ pattern covering English Language and General Mathematics.',
    requirements: { durationMinutes: 55, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 35, marks: 35 }, { type: 'written_essay', count: 2, marks: 20 }],
    sections: [{ subjectCode: 'english', count: 20 }, { subjectCode: 'general_mathematics', count: 15 }],
  },
  {
    code: 'bracu-bio-pharm', name: 'BRACU Pharmacy, Biotech & Microbiology', institutionCode: 'BRACU', unitCode: 'SPHR',
    semester: 'Spring 2027',
    description: 'BRAC University Life Sciences & Pharmacy MCQ pattern covering English, General Math, Biology, and Chemistry.',
    requirements: { durationMinutes: 70, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 45, marks: 45 }],
    sections: [{ subjectCode: 'english', count: 20 }, { subjectCode: 'general_mathematics', count: 15 }, { subjectCode: 'biology', count: 5 }, { subjectCode: 'chemistry', count: 5 }],
  },
  {
    code: 'ewu-fse', name: 'EWU FSE Sciences & Engineering Pattern', institutionCode: 'EWU', unitCode: 'FSE',
    semester: 'Spring 2027',
    description: 'East West University FSE official MCQ structure covering English, Higher Mathematics, Physics, and Chemistry.',
    requirements: { durationMinutes: 140, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 115, marks: 115 }],
    sections: [{ subjectCode: 'english', count: 40 }, { subjectCode: 'higher_mathematics', count: 38 }, { subjectCode: 'physics', count: 22 }, { subjectCode: 'chemistry', count: 15 }],
  },
  {
    code: 'ewu-fbe', name: 'EWU FBE Business & Economics Pattern', institutionCode: 'EWU', unitCode: 'FBE',
    semester: 'Spring 2027',
    description: 'East West University Business & Economics pattern covering English Grammar/Reading and Quantitative Aptitude.',
    requirements: { durationMinutes: 110, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 90, marks: 90 }],
    sections: [{ subjectCode: 'english', count: 50 }, { subjectCode: 'general_mathematics', count: 40 }],
  },
  {
    code: 'iub-sets', name: 'IUB SETS Engineering & Sciences Pattern', institutionCode: 'IUB', unitCode: 'SETS',
    semester: 'Spring 2027',
    description: 'IUB Engineering & Computer Science test covering English, Quantitative Math, Higher Math, Physics, and Chemistry.',
    requirements: { durationMinutes: 120, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 100, marks: 100 }],
    sections: [{ subjectCode: 'english', count: 35 }, { subjectCode: 'general_mathematics', count: 25 }, { subjectCode: 'higher_mathematics', count: 15 }, { subjectCode: 'physics', count: 15 }, { subjectCode: 'chemistry', count: 10 }],
  },
  {
    code: 'iub-sbe', name: 'IUB SBE Business & Liberal Arts Pattern', institutionCode: 'IUB', unitCode: 'SBE',
    semester: 'Spring 2027',
    description: 'IUB centralized admission test for Business, Economics, and Liberal Arts covering English, Math, and Analytical Reasoning.',
    requirements: { durationMinutes: 90, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 80, marks: 80 }],
    sections: [{ subjectCode: 'english', count: 40 }, { subjectCode: 'general_mathematics', count: 30 }, { subjectCode: 'analytical', count: 10 }],
  },
  {
    code: 'nsu-unified', name: 'NSU SEPS Engineering & Unified Admission', institutionCode: 'NSU', unitCode: 'SEPS',
    semester: 'Spring 2027',
    description: 'North South University centralized admission test covering English Grammar & Reading Comprehension and Quantitative Math. No calculators, no negative marking.',
    requirements: { durationMinutes: 110, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 90, marks: 90 }, { type: 'written_essay', count: 1, marks: 10 }],
    sections: [{ subjectCode: 'english', count: 40 }, { subjectCode: 'general_mathematics', count: 50 }],
  },
  {
    code: 'nsu-sbe', name: 'NSU SBE Business & Economics Pattern', institutionCode: 'NSU', unitCode: 'SBE',
    semester: 'Spring 2027',
    description: 'North South University School of Business & Economics test covering English, Quantitative Aptitude, and Essay.',
    requirements: { durationMinutes: 110, negativeMark: 0, calculatorAllowed: false, writtenEssayIncluded: true },
    questionTypes: [{ type: 'mcq', count: 90, marks: 90 }, { type: 'written_essay', count: 1, marks: 10 }],
    sections: [{ subjectCode: 'english', count: 40 }, { subjectCode: 'general_mathematics', count: 50 }],
  },
  {
    code: 'uap-cse', name: 'UAP Engineering (CSE/EEE/CE) Official Pattern', institutionCode: 'UAP', unitCode: 'SOE',
    semester: 'Spring 2027',
    description: 'University of Asia Pacific engineering admission test covering English, Higher Mathematics, and Physics.',
    requirements: { durationMinutes: 50, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 40, marks: 40 }],
    sections: [{ subjectCode: 'english', count: 10 }, { subjectCode: 'higher_mathematics', count: 15 }, { subjectCode: 'physics', count: 15 }],
  },
  {
    code: 'uap-bba', name: 'UAP BBA Business Official Pattern', institutionCode: 'UAP', unitCode: 'SOB',
    semester: 'Spring 2027',
    description: 'UAP Business Administration departmental test covering English and General Mathematics.',
    requirements: { durationMinutes: 45, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 36, marks: 36 }],
    sections: [{ subjectCode: 'english', count: 20 }, { subjectCode: 'general_mathematics', count: 16 }],
  },
  {
    code: 'uap-pharm', name: 'UAP Pharmacy Official Pattern', institutionCode: 'UAP', unitCode: 'SOM',
    semester: 'Spring 2027',
    description: 'UAP Pharmacy departmental test covering Chemistry, Biology, and English.',
    requirements: { durationMinutes: 30, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 25, marks: 25 }],
    sections: [{ subjectCode: 'english', count: 9 }, { subjectCode: 'chemistry', count: 8 }, { subjectCode: 'biology', count: 8 }],
  },
  {
    code: 'uiu-sose', name: 'UIU SoSE Engineering & Business Pattern', institutionCode: 'UIU', unitCode: 'SOSE',
    semester: 'Spring 2027',
    description: 'United International University admission pattern covering English, Quantitative Math, and Higher Math.',
    requirements: { durationMinutes: 80, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 64, marks: 64 }],
    sections: [{ subjectCode: 'english', count: 25 }, { subjectCode: 'general_mathematics', count: 25 }, { subjectCode: 'higher_mathematics', count: 14 }],
  },
  {
    code: 'uiu-pharm', name: 'UIU Pharmacy & Life Sciences Supplement', institutionCode: 'UIU', unitCode: 'SOLS',
    semester: 'Spring 2027',
    description: 'UIU School of Life Sciences test covering English, Chemistry, and Biology.',
    requirements: { durationMinutes: 45, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 30, marks: 30 }],
    sections: [{ subjectCode: 'english', count: 10 }, { subjectCode: 'chemistry', count: 10 }, { subjectCode: 'biology', count: 10 }],
  },
  {
    code: 'daily-private-uni', name: 'Daily Live Private University Sprint', institutionCode: null, unitCode: null,
    semester: 'Spring 2027',
    description: 'Daily national mock sprint across English, General Math, Higher Math, and Physics calibrated for all 8 private universities.',
    requirements: { durationMinutes: 40, negativeMark: 0, calculatorAllowed: false },
    questionTypes: [{ type: 'mcq', count: 40, marks: 40 }],
    sections: [{ subjectCode: 'english', count: 15 }, { subjectCode: 'general_mathematics', count: 15 }, { subjectCode: 'higher_mathematics', count: 5 }, { subjectCode: 'physics', count: 5 }],
  },
];

const keyUuid = (key: string) => {
  const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000001';

async function seedUniversities(q: Queryable) {
  let seeded = 0;
  for (const u of UNIVERSITIES) {
    const { rows: [inst] } = await q.query<any>(
      `INSERT INTO institutions (
         code, name, slug, short_name, kind, website, admission_url, campus,
         exam_format_type, exam_pattern_summary, theme_gradient_hex, accent_color_hex, default_department_label, is_active
       ) VALUES ($1,$2,$3,$4,'private_university',$5,$6,$7,$8,$9,$10,$11,$12,true)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name, slug = EXCLUDED.slug, short_name = EXCLUDED.short_name,
         website = EXCLUDED.website, admission_url = EXCLUDED.admission_url, campus = EXCLUDED.campus,
         exam_format_type = EXCLUDED.exam_format_type, exam_pattern_summary = EXCLUDED.exam_pattern_summary,
         theme_gradient_hex = EXCLUDED.theme_gradient_hex, accent_color_hex = EXCLUDED.accent_color_hex,
         default_department_label = EXCLUDED.default_department_label, updated_at = now()
       RETURNING id`,
      [
        u.code, u.name, u.slug, u.shortName, u.website, u.admissionUrl, u.campus,
        u.examFormatType, u.examPatternSummary, u.themeGradientHex, u.accentColorHex, u.defaultDepartmentLabel,
      ],
    );

    const activeUnitCodes = u.units.map((x) => x.code);
    await q.query(
      `UPDATE admission_units SET is_active = false WHERE institution_id = $1 AND NOT (code = ANY($2::text[]))`,
      [inst.id, activeUnitCodes],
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

    const activeProgramSlugs = u.programs.map((x) => x.slug);
    await q.query(
      `UPDATE programs SET is_active = false, updated_at = now() WHERE institution_id = $1 AND NOT (slug = ANY($2::text[]))`,
      [inst.id, activeProgramSlugs],
    );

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
       ON CONFLICT (institution_id, label) DO UPDATE SET
         notes = EXCLUDED.notes, application_fee = EXCLUDED.application_fee,
         application_fee_paisa = EXCLUDED.application_fee_paisa, source_url = EXCLUDED.source_url`,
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

async function seedCurriculumAndBlueprints(q: Queryable) {
  const subjectIds = new Map<string, number>();
  for (const subj of CURRICULUM) {
    const { rows: [sr] } = await q.query<any>(
      `INSERT INTO subjects (code, name) VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [subj.code, subj.name],
    );
    subjectIds.set(subj.code, Number(sr.id));
    for (let idx = 0; idx < subj.chapters.length; idx++) {
      const ch = subj.chapters[idx];
      const { rows: [cr] } = await q.query<any>(
        `INSERT INTO chapters (subject_id, paper, chapter_number, code, name, name_bn, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (subject_id, code) DO UPDATE SET
           name = EXCLUDED.name,
           name_bn = EXCLUDED.name_bn,
           paper = EXCLUDED.paper,
           chapter_number = EXCLUDED.chapter_number,
           sort_order = EXCLUDED.sort_order
         RETURNING id`,
        [sr.id, ch.paper ?? null, ch.chapterNumber ?? idx + 1, ch.code, ch.name, ch.nameBn ?? null, idx + 1],
      );
      for (let tidx = 0; tidx < ch.topics.length; tidx++) {
        const tp = ch.topics[tidx];
        await q.query(
          `INSERT INTO topics (chapter_id, code, name, name_bn, sort_order) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (chapter_id, code) DO UPDATE SET
             name = EXCLUDED.name,
             name_bn = COALESCE(EXCLUDED.name_bn, topics.name_bn),
             sort_order = EXCLUDED.sort_order`,
          [cr.id, tp.code, tp.name, tp.nameBn ?? null, tidx + 1],
        );
      }
    }
    const validChapterCodes = subj.chapters.map((c) => c.code);
    await q.query(
      `DELETE FROM topics t USING chapters c
       WHERE t.chapter_id = c.id AND c.subject_id = $1 AND c.code <> ALL($2::text[])
         AND NOT EXISTS (SELECT 1 FROM questions q WHERE q.topic_id = t.id)`,
      [sr.id, validChapterCodes],
    );
    await q.query(
      `DELETE FROM chapters c
       WHERE c.subject_id = $1 AND c.code <> ALL($2::text[])
         AND NOT EXISTS (SELECT 1 FROM topics t WHERE t.chapter_id = c.id)`,
      [sr.id, validChapterCodes],
    );
  }

  for (const cat of EXAM_CATEGORIES) {
    await q.query(
      `INSERT INTO exam_categories (slug, name, placement, is_ranked, max_attempts, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, placement = EXCLUDED.placement,
         is_ranked = EXCLUDED.is_ranked, max_attempts = EXCLUDED.max_attempts, sort_order = EXCLUDED.sort_order`,
      [cat.slug, cat.name, cat.placement, cat.isRanked, cat.maxAttempts, cat.sortOrder],
    );
  }

  let blueprintsSeeded = 0;
  for (const bp of BLUEPRINTS) {
    let unitId: string | null = null;
    if (bp.institutionCode && bp.unitCode) {
      const { rows: [u] } = await q.query<any>(
        `SELECT u.id FROM admission_units u JOIN institutions i ON i.id = u.institution_id
         WHERE i.code = $1 AND u.code = $2`,
        [bp.institutionCode, bp.unitCode],
      );
      unitId = u?.id ?? null;
    }
    const { rows: [savedBp] } = await q.query<any>(
      `INSERT INTO blueprints (code, name, description, semester, requirements, question_types, unit_id, is_active, updated_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, true, $8)
       ON CONFLICT (code) DO UPDATE SET
         name = EXCLUDED.name, description = EXCLUDED.description, semester = EXCLUDED.semester,
         requirements = EXCLUDED.requirements, question_types = EXCLUDED.question_types,
         unit_id = EXCLUDED.unit_id, is_active = true, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING version`,
      [bp.code, bp.name, bp.description, bp.semester, JSON.stringify(bp.requirements), JSON.stringify(bp.questionTypes), unitId, SYSTEM_ACTOR],
    );
    await q.query(`DELETE FROM blueprint_sections WHERE blueprint_code = $1`, [bp.code]);
    for (let pos = 0; pos < bp.sections.length; pos++) {
      const sec = bp.sections[pos];
      const sid = subjectIds.get(sec.subjectCode);
      if (sid) {
        await q.query(
          `INSERT INTO blueprint_sections (blueprint_code, position, subject_id, count) VALUES ($1, $2, $3, $4)`,
          [bp.code, pos + 1, sid, sec.count],
        );
      }
    }
    await emit(q, Topics.blueprintPublished, keyUuid(`blueprint:${bp.code}`), BlueprintPublished.parse({
      code: bp.code, version: Number(savedBp.version), name: bp.name, unitId,
      institutionCode: bp.institutionCode, unitCode: bp.unitCode,
      sections: bp.sections, isActive: true,
    }));
    blueprintsSeeded++;
  }

  const { rows: [{ n: rulesN }] } = await q.query<any>(`SELECT count(*)::int n FROM exam_schedule_rules`);
  if (rulesN === 0) {
    await q.query(
      `INSERT INTO exam_schedule_rules (category_slug, institution_code, title_template, cadence, window_start, window_end, timezone, duration_min, blueprint_code, generate_days_ahead, is_active)
       VALUES ('daily_live', NULL, 'Daily Live Private University Sprint — {date}', 'daily', '10:00:00', '22:00:00', 'Asia/Dhaka', 40, 'daily-private-uni', 3, true)`,
    );
  }
  return blueprintsSeeded;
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
    const blueprints = await db.tx((q) => seedCurriculumAndBlueprints(q));
    const bdInsts = await seedEducationalInstitutions(db, seedDir);
    const emInsts = await seedEnglishMediumInstitutions(db, seedDir);
    if (unis || blueprints || bdInsts || emInsts) {
      log?.info({ unis, blueprints, bdInsts, emInsts }, 'catalog seed complete');
    }
  } catch (err) {
    log?.error({ err }, 'catalog seed failed');
  }
}
