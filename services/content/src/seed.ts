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
  chapters: Array<{ code: string; name: string; paper?: 1 | 2; topics: Array<{ code: string; name: string }> }>;
}> = [
  {
    code: 'english',
    name: 'English',
    chapters: [
      {
        code: 'grammar_and_structure',
        name: 'Grammar & Sentence Structure',
        topics: [
          { code: 'grammar_and_usage', name: 'Grammar, Parts of Speech & Usage' },
          { code: 'vocabulary_idioms', name: 'Vocabulary, Synonyms, Antonyms & Idioms' },
        ],
      },
      {
        code: 'comprehension_and_cloze',
        name: 'Reading & Cloze Passages',
        topics: [
          { code: 'reading_comprehension', name: 'Reading Comprehension & Inference' },
          { code: 'cloze_test', name: 'Cloze Test & Fill in the Blanks' },
        ],
      },
    ],
  },
  {
    code: 'general_mathematics',
    name: 'General Mathematics & Quantitative',
    chapters: [
      {
        code: 'algebra_and_arithmetic',
        name: 'Algebra & Arithmetic',
        topics: [
          { code: 'algebra', name: 'Algebra, Equations & Inequalities' },
          { code: 'arithmetic', name: 'Arithmetic, Percentage, Ratio & Profit/Loss' },
          { code: 'sets_and_probability', name: 'Sets, Permutations & Probability' },
        ],
      },
      {
        code: 'geometry_and_trig',
        name: 'Geometry & Trigonometry',
        topics: [
          { code: 'geometry', name: 'Geometry, Triangles & Circles' },
          { code: 'trigonometry', name: 'Trigonometry & Mensuration' },
        ],
      },
    ],
  },
  {
    code: 'higher_mathematics',
    name: 'Higher Mathematics',
    chapters: [
      {
        code: 'higher_math_1',
        name: 'Higher Math 1st Paper',
        paper: 1,
        topics: [
          { code: 'linear_algebra', name: 'Matrices & Determinants' },
          { code: 'vectors', name: 'Vectors' },
          { code: 'coordinate_geometry', name: 'Straight Lines & Circles' },
        ],
      },
      {
        code: 'higher_math_2',
        name: 'Higher Math 2nd Paper',
        paper: 2,
        topics: [
          { code: 'calculus', name: 'Differentiation & Integration (Calculus)' },
          { code: 'conics', name: 'Conics & Complex Numbers' },
          { code: 'polynomials_complex', name: 'Polynomials, Statics & Dynamics' },
        ],
      },
    ],
  },
  {
    code: 'physics',
    name: 'Physics',
    chapters: [
      {
        code: 'physics_1',
        name: 'Physics 1st Paper',
        paper: 1,
        topics: [
          { code: 'mechanics', name: 'Mechanics, Kinematics, Work & Gravitation' },
          { code: 'fluids_and_matter', name: 'Properties of Matter, Fluids & Elasticity' },
        ],
      },
      {
        code: 'physics_2',
        name: 'Physics 2nd Paper',
        paper: 2,
        topics: [
          { code: 'electricity', name: 'Electricity, Magnetism & Optics' },
          { code: 'modern_physics', name: 'Thermodynamics, Modern Physics & Semiconductors' },
        ],
      },
    ],
  },
  {
    code: 'chemistry',
    name: 'Chemistry',
    chapters: [
      {
        code: 'chemistry_1',
        name: 'Chemistry 1st Paper',
        paper: 1,
        topics: [
          { code: 'atomic_structure', name: 'Atomic Structure, Periodic Table & Bonding' },
          { code: 'chemical_equilibrium', name: 'Chemical Equilibrium, Kinetics & Acids/Bases' },
        ],
      },
      {
        code: 'chemistry_2',
        name: 'Chemistry 2nd Paper',
        paper: 2,
        topics: [
          { code: 'organic_chemistry', name: 'Organic Chemistry & Hydrocarbons' },
          { code: 'redox_electrochem', name: 'Quantitative Chemistry & Electrochemistry' },
        ],
      },
    ],
  },
  {
    code: 'biology',
    name: 'Biology',
    chapters: [
      {
        code: 'biology_1',
        name: 'Biology 1st Paper (Botany)',
        paper: 1,
        topics: [
          { code: 'cell_biology', name: 'Cell Biology & Cell Division' },
          { code: 'botany', name: 'Botany, Plant Physiology & Reproduction' },
        ],
      },
      {
        code: 'biology_2',
        name: 'Biology 2nd Paper (Zoology)',
        paper: 2,
        topics: [
          { code: 'human_physiology', name: 'Human Physiology, Blood & Digestion' },
          { code: 'genetics', name: 'Genetics, Evolution & Biotechnology' },
        ],
      },
    ],
  },
  {
    code: 'analytical',
    name: 'Analytical & Critical Reasoning',
    chapters: [
      {
        code: 'reasoning',
        name: 'Analytical & Verbal Reasoning',
        topics: [
          { code: 'critical_reasoning', name: 'Critical Reasoning & Logic' },
          { code: 'analytical_puzzles', name: 'Analytical Puzzles & Sequences' },
        ],
      },
    ],
  },
  {
    code: 'gk',
    name: 'General Knowledge & ICT',
    chapters: [
      {
        code: 'general_affairs',
        name: 'Bangladesh, International & ICT',
        topics: [
          { code: 'bangladesh_affairs', name: 'Bangladesh Affairs & Constitution' },
          { code: 'international_affairs', name: 'International Affairs & Current Events' },
          { code: 'ict_fundamentals', name: 'ICT & Computing Fundamentals' },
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
        `INSERT INTO chapters (subject_id, paper, code, name, sort_order) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (subject_id, code) DO UPDATE SET name = EXCLUDED.name, paper = EXCLUDED.paper, sort_order = EXCLUDED.sort_order
         RETURNING id`,
        [sr.id, ch.paper ?? null, ch.code, ch.name, idx + 1],
      );
      for (const tp of ch.topics) {
        await q.query(
          `INSERT INTO topics (chapter_id, code, name) VALUES ($1, $2, $3)
           ON CONFLICT (chapter_id, code) DO UPDATE SET name = EXCLUDED.name`,
          [cr.id, tp.code, tp.name],
        );
      }
    }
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
