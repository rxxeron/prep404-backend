#!/usr/bin/env node
/**
 * Reclassifies HSC questions in content.questions (and syncs assessment.question_versions)
 * into official individual NCTB Subject -> Paper -> Chapter -> Topic buckets using
 * bilingual Bangla + English syllabus keyword & formula scoring.
 *
 * Usage:
 *   node scripts/reclassify_hsc_questions.mjs --dry-run   (default, read-only)
 *   node scripts/reclassify_hsc_questions.mjs --apply     (updates Postgres atomically)
 */
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const BATCH_SIZE = 5000;

/**
 * Per-subject bilingual regex rules mapped to canonical topic.code.
 * Higher weight = more specific chapter indicator.
 */
const RULES = {
  physics: [
    // Paper 1
    { code: 'measurement_units_vectors', weight: 2, re: /মাত্রা|স্লাইড ক্যালিপার্স|স্ক্রু গজ|ভার্নিয়ার|পরিমাপ|ত্রুটি|আলোকবর্ষ|পারসেক|SI একক|dimension|vernier|screw gauge|significant figure|error analysis|percentage error/i },
    { code: 'phys1_vectors_core', weight: 3, re: /ভেক্টর|সদিক রাশি|অদিক রাশি|স্কেলার|লব্ধি|ডট গুণ|ক্রস গুণ|একক ভেক্টর|অবস্থান ভেক্টর|নদী.*নৌকা|স্রোত.*বেগ|গ্রেডিয়েন্ট|ডাইভারজেন্স|কার্ল|vector|dot product|cross product|unit vector|resultant|divergence|curl|gradient|\\hat\{?[ijk]\}?/i },
    { code: 'kinematics_dynamics', weight: 3, re: /প্রাস|উড্ডয়নকাল|সর্বাধিক উচ্চতা|আনুভূমিক পাল্লা|সুষম ত্বরণ|মন্দন|অবস্থান-সময়|বেগ-সময়|গতির সমীকরণ|projectile|range|time of flight|uniform acceleration|retardation|kinematic|v\s*=\s*u\s*\+\s*at/i },
    { code: 'phys1_newtonian_core', weight: 3, re: /নিউটনের.*সূত্র|ভরবেগ|বলের ঘাত|জড়তার ভ্রামক|চক্রগতির ব্যাসার্ধ|টর্ক|কৌণিক ভরবেগ|কেন্দ্রমুখী|কেন্দ্রবিমুখী|ব্যাংকিং|ঘর্ষণ|সংঘর্ষ|রকেট|newton|momentum|impulse|moment of inertia|radius of gyration|torque|angular momentum|centripetal|banking|friction|collision/i },
    { code: 'mechanics', weight: 3, re: /কাজ.*শক্তি|গতিশক্তি|বিভব শক্তি|স্থিতি শক্তি|কর্মদক্ষতা|ক্ষমতা|অশ্বক্ষমতা|সংরক্ষণশীল বল|অসংরক্ষণশীল|কুয়া|পাম্প|স্প্রিং.*কাজ|kinetic energy|potential energy|work done|horsepower|efficiency|conservative force/i },
    { code: 'phys1_gravitation_core', weight: 4, re: /মহাকর্ষ|অভিকর্ষ|মুক্তিবেগ|কৃত্রিম উপগ্রহ|কেপলার|ভূ-স্থির|অভিকর্ষজ ত্বরণ|মহাকর্ষীয় বিভব|মহাকর্ষীয় প্রাবল্য|পৃথিবীর ব্যাসার্ধ|gravitation|escape velocity|orbital velocity|satellite|kepler|geostationary/i },
    { code: 'fluids_and_matter', weight: 4, re: /স্থিতিস্থাপকতা|ইয়ং|পীড়ন|বিকৃতি|পয়সন|পৃষ্ঠটান|কৈশিক|সান্দ্রতা|স্টোকস|প্রান্তিক বেগ|বার্নোলি|আর্কিমিডিস|প্লবতা|হুকের সূত্র|elasticity|young'?s modulus|stress|strain|poisson|surface tension|capillary|viscosity|stokes|terminal velocity|bernoulli|buoyancy/i },
    { code: 'phys1_periodic_motion_core', weight: 4, re: /সরল ছন্দিত|সরল দোলক|সেকেন্ড দোলক|দোলনকাল|কম্পাঙ্ক.*দোলক|স্প্রিং ধ্রুবক|পাহাড়ের উচ্চতা.*দোলক|simple harmonic|shm|simple pendulum|second pendulum|time period|spring constant|oscillation/i },
    { code: 'waves_shm_gas', weight: 3, re: /তরঙ্গ|অগ্রগামী তরঙ্গ|স্থির তরঙ্গ|বিট|স্বরকম্প|ডপলার|শব্দের বেগ|তীব্রতা লেভেল|ডেসিবেল|সুরশলাকা|অনুনাদ|আড় তরঙ্গ|লম্বিক তরঙ্গ|wave|standing wave|beats|doppler|decibel|intensity level|tuning fork|resonance|organ pipe/i },
    { code: 'phys1_ideal_gas_core', weight: 4, re: /আদর্শ গ্যাস|বয়েল|চার্লস|মূল গড় বর্গবেগ|স্বাধীনতার মাত্রা|গড় মুক্ত পথ|শিশিরাঙ্ক|আপেক্ষিক আর্দ্রতা|সম্পৃক্ত বাষ্প|পরম শূন্য|গ্যাসের গতিতত্ত্ব|বোল্টজম্যান|ideal gas|boyle|charles|rms velocity|degrees of freedom|mean free path|dew point|relative humidity|absolute zero|boltzmann/i },
    // Paper 2
    { code: 'thermodynamics', weight: 4, re: /তাপগতিবিদ্যা|কার্নো|এনট্রপি|সমোষ্ণ|রুদ্ধতাপীয়|সমচাপ|সমআয়তন|তাপ ইঞ্জিন|রেফ্রিজারেটর|আপেক্ষিক তাপ|মোলার আপেক্ষিক তাপ|তাপীয় সমতা|থার্মোমিটার|thermodynamic|carnot|entropy|isothermal|adiabatic|isobaric|isochoric|heat engine|refrigerator|specific heat|C_p|C_v/i },
    { code: 'electrostatics_capacitors', weight: 4, re: /স্থির তড়িৎ|কুলম্ব|তড়িৎ ক্ষেত্র|তড়িৎ প্রাবল্য|তড়িৎ বিভব|তড়িৎ দ্বিমেরু|গাউসের সূত্র|ধারক|ধারকত্ব|পরাভৈদ্যুতিক|ডাইইলেকট্রিক|চার্জ.*আকর্ষণ|coulomb|electric field|electric potential|dipole|gauss'?s law|capacitor|capacitance|dielectric/i },
    { code: 'electricity', weight: 4, re: /চল তড়িৎ|ওহমের সূত্র|রোধ|আপেক্ষিক রোধ|কার্শফ|হুইটস্টোন|মিটার ব্রিজ|পটেনশিওমিটার|শান্ট|অ্যামিটার|ভোল্টমিটার|গ্যালভানোমিটার|তড়িৎ চালক শক্তি|জুলের সূত্র|কিলোওয়াট ঘণ্টা|ohm'?s law|resistance|resistivity|kirchhoff|wheatstone|potentiometer|shunt|ammeter|voltmeter|galvanometer|emf/i },
    { code: 'phys2_magnetism_core', weight: 4, re: /চুম্বক|চৌম্বক ক্ষেত্র|বায়ো-স্যাভার্ট|অ্যাম্পিয়ারের সূত্র|লরেঞ্জ বল|হল ক্রিয়া|বিনতি|বিচ্যুতি|প্যারাচৌম্বক|ডায়াচৌম্বক|ফেরোচৌম্বক|হিস্টেরেসিস|সলিনয়েড|টেসলা|magnetic|biot-?savart|ampere'?s law|lorentz|hall effect|dip angle|declination|ferromagnetic|paramagnetic|diamagnetic|solenoid|tesla/i },
    { code: 'phys2_em_induction_core', weight: 4, re: /তড়িৎ চৌম্বক আবেশ|ফ্যারাডের.*আবেশ|লেঞ্জের সূত্র|স্বকীয় আবেশ|পারস্পরিক আবেশ|পরিবর্তী প্রবাহ|ডায়নামো|জেনারেটর|ট্রান্সফরমার|চৌম্বক ফ্লাক্স|হেনরি|weber|magnetic flux|faraday'?s law|lenz'?s law|inductance|alternating current|transformer|dynamo|generator|henry/i },
    { code: 'optics', weight: 4, re: /দর্পণ|লেন্স|প্রতিফলন|প্রতিসরণ|পূর্ণ অভ্যন্তরীণ|সংকট কোণ|প্রিজম|বিচ্যুতি কোণ|ফোকাস দূরত্ব|বিবর্ধন|অণুবীক্ষণ|দূরবীক্ষণ|মায়োপিয়া|হাইপারমেট্রোপিয়া|ডায়াপ্টার|mirror|lens|reflection|refraction|total internal|critical angle|prism|focal length|magnification|microscope|diopter|snell/i },
    { code: 'phys2_physical_optics_core', weight: 4, re: /ভৌত আলোক|তরঙ্গমুখ|হাইগেনস|ব্যতিচার|ইয়ংয়ের দ্বি-চির|ডোরা|অপবর্তন|গ্রেটিং|সমবর্তন|ব্রুস্টার|পোলারয়েড|তড়িৎচুম্বকীয় তরঙ্গ|পয়েন্টিং|wavefront|huygens|interference|young'?s double|fringe|diffraction|grating|polarization|brewster|electromagnetic wave/i },
    { code: 'modern_physics', weight: 4, re: /আপেক্ষিকতা|আইনস্টাইন|কাল দীর্ঘায়ন|দৈর্ঘ্য সংকোচন|ভর বৃদ্ধি|আলোক-তড়িৎ|ফটোতড়িৎ|কার্য অপেক্ষক|সূচন কম্পাঙ্ক|কম্পটন|ডি-ব্রগলি|হাইজেনবার্গ|কৃষ্ণবস্তু|প্ল্যাঙ্ক|এক্স-রে|relativity|time dilation|length contraction|photoelectric|work function|threshold frequency|compton|de broglie|heisenberg|blackbody|planck|x-?ray/i },
    { code: 'phys2_atomic_nuclear_core', weight: 4, re: /বোরের পরমাণু|রাদারফোর্ড|হাইড্রোজেন বর্ণালি|লাইম্যান|বামার|তেজস্ক্রিয়|অর্ধায়ু|গড় আয়ু|ক্ষয় ধ্রুবক|ভর ত্রুটি|বন্ধন শক্তি|ফিশন|ফিউশন|নিউক্লীয়|আলফা কণা|বিটা কণা|গামা রশ্মি|bohr|rutherford|lyman|balmer|radioactiv|half-?life|decay constant|mass defect|binding energy|fission|fusion|nuclear/i },
    { code: 'semiconductors_electronics', weight: 4, re: /অর্ধপরিবাহী|সেমিকন্ডাক্টর|ডায়োড|p-n জংশন|রেক্টিফায়ার|ট্রানজিস্টর|বিবর্ধক|ডোপিং|এন-টাইপ|পি-টাইপ|নিষিদ্ধ ব্যান্ড|লজিক গেট|বুলিয়ান|semiconductor|diode|p-?n junction|rectifier|transistor|amplifier|doping|n-?type|p-?type|band gap|logic gate/i },
    { code: 'phys2_astronomy_core', weight: 4, re: /জ্যোতির্বিজ্ঞান|কৃষ্ণগহ্বর|ব্ল্যাক হোল|ইভেন্ট হরাইজন|শ্বেত বামন|নিউট্রন তারা|সুপারনোভা|হাবল|বিগ ব্যাং|পালসার|কোয়াসার|চন্দ্রশেখর|মহাবিশ্ব|astronomy|black hole|event horizon|white dwarf|neutron star|supernova|hubble|big bang|pulsar|quasar|chandrasekhar/i },
  ],

  chemistry: [
    // Paper 1
    { code: 'chem1_lab_safety_core', weight: 4, re: /ল্যাবরেটরি|বুরেট|পিপেট|পল-বুঙ্গি|ব্যালেন্স|অ্যাপ্রোন|সেফটি গগলস|ফিউম হুড|হ্যাজার্ড|বিষাক্ত বিকারক|রাইডার ধ্রুবক|laboratory|burette|pipette|rider constant|fume hood|hazard symbol|glassware/i },
    { code: 'atomic_structure', weight: 3, re: /কোয়ান্টাম সংখ্যা|অরবিটাল|আউফবাউ|হুন্ড|পাউলি|বোর.*পরমাণু|রাদারফোর্ড|আইসোটোপ|আইসোবার|আইসোটোন|বর্ণালি|রিডবার্গ|লাইম্যান|বামার|প্যাশ্চেন|quantum number|orbital|aufbau|hund|pauli|isotope|isobar|isotone|rydberg|spectrum|electron configuration/i },
    { code: 'qualitative_analysis', weight: 4, re: /দ্রাব্যতা|দ্রাব্যতা গুণফল|আয়নিক গুণফল|সমআয়ন|নেসলার|অধঃক্ষেপ|শিখা পরীক্ষা|ক্রোমাটোগ্রাফি|পাতন|আংশিক পাতন|কেলাসন|দ্রাবক নিষ্কাশন|solubility product|k_?sp|common ion|nessler|precipitate|flame test|chromatography|distillation|crystallization/i },
    { code: 'periodic_bonding', weight: 4, re: /পর্যায় সারণি|আয়নীকরণ শক্তি|ইলেকট্রন আসক্তি|তড়িৎ ঋণাত্মকতা|সংকরায়ন|হাইব্রিডাইজেশন|VSEPR|ফাজান|হাইড্রোজেন বন্ধন|সমযোজী|আয়নিক বন্ধন|সন্নিবেশ বন্ধন|ভ্যান্ডারওয়ালস|সিগমা.*পাই|পোলারায়ন|d-ব্লক|অবস্থান্তর|ionization energy|electron affinity|electronegativity|hybridization|sp3|sp2|fajan|hydrogen bond|covalent|coordinate bond|van der waals|transition metal/i },
    { code: 'chemical_equilibrium', weight: 4, re: /রাসায়নিক সাম্যাবস্থা|লা শাতেলিয়ের|K_?p|K_?c|বিক্রিয়ার হার|সক্রিয়ণ শক্তি|প্রভাবক|pH|pOH|বাফার|অসওয়াল্ড|লঘুকরণ সূত্র|তাপরসায়ন|হেসের সূত্র|এনথালপি|প্রশমন তাপ|দহন তাপ|le chatelier|equilibrium|activation energy|catalyst|buffer|ostwald|hess'?s law|enthalpy|thermochemistry|rate constant/i },
    { code: 'chem1_vocational_core', weight: 4, re: /কর্মমুখী রসায়ন|খাদ্য সংরক্ষণ|ভিনেগার|মল্ট ভিনেগার|প্রিজারভেটিভ|কোয়াগুলেশন|ইমালশন|কলয়েড|সাসপেনশন|দুধ|মাখন|টয়লেট্রিজ|গ্লাস ক্লিনার|ট্যালকম পাউডার|ভ্যানিশিং ক্রিম|কোল্ড ক্রিম|vinegar|preservative|coagulation|emulsion|colloid|suspension|toiletries|glass cleaner|talcum/i },
    // Paper 2
    { code: 'environmental_chemistry', weight: 4, re: /পরিবেশ রসায়ন|বয়েলের সূত্র|চার্লসের সূত্র|ডাল্টনের আংশিক|গ্রাহামের ব্যাপন|ভ্যান্ডারওয়ালস সমীকরণ|BOD|COD|DO|TDS|আর্সেনিক|গ্রিনহাউস|ওজোন স্তর|এসিড বৃষ্টি|ব্রনস্টেড|লুইস এসিড|অনুবন্ধী ক্ষার|খরতা|boyle|charles|dalton'?s law|graham'?s law|greenhouse|ozone|acid rain|bronsted|lewis acid|conjugate|water hardness/i },
    { code: 'organic_hydrocarbons', weight: 4, re: /IUPAC|সমাণুতা|আলোক সক্রিয়|জ্যামিতিক সমাণু|অ্যালকেন|অ্যালকিন|অ্যালকাইন|মারকনিকভ|খারাশ|ওজোনোলাইসিস|বেনজিন|অ্যারোমেটিক|হাকেল|ফ্রিডেল-ক্রাফট|টলুইন|উর্টজ|isomer|enantiomer|alkane|alkene|alkyne|markovnikov|ozonolysis|benzene|aromatic|huckel|friedel-?crafts|toluene|wurtz/i },
    { code: 'organic_chemistry', weight: 4, re: /অ্যালকোহল|ফেনল|ইথার|অ্যালডিহাইড|কিটোন|কার্বক্সিলিক|অ্যামিন|অ্যামাইড|এস্টার|গ্রিগনার্ড|লুকাস বিকারক|টলেন|ফেলিং|ক্যানিজারো|অ্যালডল|হ্যালোফর্ম|আয়োডোফর্ম|হফম্যান|ডায়াজোনিয়াম|পলিমার|নাইলন|পলিথিন|SN1|SN2|alcohol|phenol|ether|aldehyde|ketone|carboxylic|amine|ester|grignard|lucas|tollens|fehling|cannizzaro|aldol|haloform|iodoform|hofmann|diazonium|polymer/i },
    { code: 'quantitative_stoichiometry', weight: 4, re: /পরিমাণগত রসায়ন|মোলারিটি|মোলার|নরমালিটি|ppm|টাইট্রেশন|প্রাইমারি স্ট্যান্ডার্ড|সেকেন্ডারি স্ট্যান্ডার্ড|নির্দেশক|ফেনলফথ্যালিন|মিথাইল অরেঞ্জ|জারণ সংখ্যা|আয়োডোমিতি|আয়োডিমিতি|বিয়ার-ল্যাম্বার্ট|molarity|normality|titration|primary standard|indicator|phenolphthalein|methyl orange|oxidation number|iodometr|beer-?lambert|stoichiometry/i },
    { code: 'redox_electrochem', weight: 4, re: /তড়িৎ রসায়ন|তড়িৎ বিশ্লেষণ|ফ্যারাডের.*সূত্র|তড়িৎ রাসায়নিক তুল্যাঙ্ক|নার্নস্ট|তড়িৎদ্বার বিভব|গ্যালভানিক|ড্যানিয়েল কোষ|লবণ সেতু|ফুয়েল সেল|লিথিয়াম আয়ন|লেড স্টোরেজ|অ্যানোড|ক্যাথোড|electrolysis|faraday|nernst|electrode potential|galvanic|daniell|salt bridge|fuel cell|lithium-?ion|lead storage|anode|cathode/i },
    { code: 'chem2_economic_core', weight: 4, re: /অর্থনৈতিক রসায়ন|কয়লা|প্রাকৃতিক গ্যাস|ইউরিয়া|সিমেন্ট|পোর্টল্যান্ড|কাচ|সিরামিক|পাল্প|কাগজ|চামড়া|ট্যানিং|ন্যানোটেকনোলজি|ন্যানোপার্টিকেল|ETP|coal|natural gas|urea|portland cement|ceramic|pulp and paper|tanning|nanotechnology|nanoparticle/i },
  ],

  higher_mathematics: [
    // Paper 1
    { code: 'linear_algebra', weight: 4, re: /ম্যাট্রিক্স|নির্ণায়ক|ব্যতিক্রমী|অব্যতিক্রমী|বিপরীত ম্যাট্রিক্স|ট্রান্সপোজ|প্রতিসম|বক্র-প্রতিসম|অনুরাশি|সহগুণক|ক্রেমার|matrix|matrices|determinant|singular|inverse matrix|transpose|symmetric|cofactor|cramer/i },
    { code: 'vectors', weight: 4, re: /ভেক্টর|ডট গুণ|ক্রস গুণ|লম্ব অভিক্ষেপ|সমান্তরাল ভেক্টর|একক ভেক্টর|অবস্থান ভেক্টর|vector|dot product|cross product|projection|collinear|coplanar/i },
    { code: 'coordinate_geometry', weight: 4, re: /সরলরেখা|ঢাল|পোলার স্থানাঙ্ক|কার্তেসীয়|অন্তর্বিভক্ত|বহির্বিভক্ত|লম্ব দূরত্ব|সঞ্চারপথ|ভরকেন্দ্র|পরিকেন্দ্র|অন্তঃকেন্দ্র|straight line|slope|polar coordinate|cartesian|perpendicular distance|locus|centroid|circumcenter|incenter/i },
    { code: 'circles_2d', weight: 4, re: /বৃত্ত|স্পর্শক.*বৃত্ত|অভিলম্ব.*বৃত্ত|জ্যা|ব্যাসার্ধ.*বৃত্ত|কেন্দ্র.*বৃত্ত|সাধারণ জ্যা|circle|tangent to.*circle|chord|radius.*circle|x\^2\s*\+\s*y\^2/i },
    { code: 'permutations_combinations', weight: 4, re: /বিন্যাস|সমাবেশ|ফ্যাক্টরিয়াল|সাজানো|নির্বাচন|কমিটি|চক্রবিন্যাস|permutation|combination|factorial|arrange|committee|\^nP_r|\^nC_r|nPr|nCr/i },
    { code: 'hm1_trig_ratios_core', weight: 3, re: /রেডিয়ান|বৃত্তকলা|চাপের দৈর্ঘ্য|ষাটমূলক|বৃত্তীয় পদ্ধতি|radian|arc length|sector area|sexagesimal/i },
    { code: 'hm_trigonometry', weight: 3, re: /ত্রিকোণমিতি|সংযুক্ত কোণ|সাইন সূত্র|কোসাইন সূত্র|গুণিতক কোণ|উপগুণিতক|\\sin|\\cos|\\tan|\\cot|\\sec|\\csc|sin\s*\(|cos\s*\(|tan\s*\(|trigonometr/i },
    { code: 'functions_graphs', weight: 4, re: /ফাংশন|ডোমেন|রেঞ্জ|কোডোমেন|এক-এক ফাংশন|সার্বিক ফাংশন|বিপরীত ফাংশন|সংযোজিত ফাংশন|domain|range|codomain|one-?to-?one|onto|bijective|inverse function|f\^\{?-1\}?|fog|gof/i },
    { code: 'limits_differentiation', weight: 4, re: /অন্তরীকরণ|অন্তরক|লিমিট|সীমা|অবিচ্ছিন্নতা|গুরুমান|লঘুমান|চরমমান|স্পর্শকের ঢাল|লা হসপিটাল|ম্যাকলরিন|differenti|derivative|limit|\\lim|continuity|maxima|minima|l'?hopital|dy\/dx|\\frac\{d\}\{dx\}/i },
    { code: 'calculus', weight: 4, re: /যোগজীকরণ|সমাকলন|যোগজ|নির্দিষ্ট যোগজ|অনির্দিষ্ট যোগজ|ক্ষেত্রফল.*আবদ্ধ|integrat|integral|\\int/i },
    // Paper 2
    { code: 'real_numbers_inequalities', weight: 4, re: /বাস্তব সংখ্যা|অসমতা|পরমমান|সুপ্রিমাম|ইনফিমাম|উর্ধ্বসীমা|নিম্নসীমা|real number|inequality|absolute value|supremum|infimum/i },
    { code: 'hm2_linear_prog_core', weight: 4, re: /যোগাশ্রয়ী প্রোগ্রাম|অভিষ্ট ফাংশন|সম্ভাব্য অঞ্চল|সর্বোচ্চকরণ|সর্বনিম্নকরণ|linear programming|objective function|feasible region|constraints/i },
    { code: 'complex_numbers', weight: 4, re: /জটিল সংখ্যা|কাল্পনিক|মডুলাস|আর্গুমেন্ট|অনুবন্ধী জটিল|এককের ঘনমূল|ডি-ময়ভার|আর্গন্ড|complex number|imaginary|modulus|argument|conjugate|cube root of unity|de moivre|argand|\\omega/i },
    { code: 'polynomials_complex', weight: 4, re: /বহুপদী|দ্বিঘাত সমীকরণ|নিশ্চায়ক|পৃথায়ক|মূলদ্বয়|জটিল মূল|polynomial|quadratic equation|discriminant|roots of.*equation/i },
    { code: 'hm2_binomial_core', weight: 4, re: /দ্বিপদী|বিস্তৃতি|মধ্যপদ|x বর্জিত পদ|সাধারণ পদ|প্যাসকেল|binomial|expansion|middle term|independent of x|general term/i },
    { code: 'conics', weight: 4, re: /কনিক|পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|উপকেন্দ্র|নিয়ামক|উৎকেন্দ্রিকতা|উপকেন্দ্রিক লম্ব|অসীমতট|conic|parabola|ellipse|hyperbola|focus|directrix|eccentricity|latus rectum|asymptote/i },
    { code: 'inverse_trigonometry', weight: 4, re: /বিপরীত ত্রিকোণমিতিক|মুখ্য মান|সাধারণ সমাধান|sin\^\{?-1\}?|cos\^\{?-1\}?|tan\^\{?-1\}?|arcsin|arccos|arctan|inverse trig/i },
    { code: 'statics_dynamics', weight: 4, re: /স্থিতিবিদ্যা|সামান্তরিক সূত্র|লামির উপপাদ্য|সদৃশ সমান্তরাল বল|বিসদৃশ সমান্তরাল|বলজোট|লব্ধি বল|statics|lami'?s theorem|parallel forces|equilibrium of forces|couple/i },
    { code: 'hm2_plane_motion_core', weight: 4, re: /সমতলে.*গতি|প্রাস|সর্বাধিক উচ্চতা|পাল্লা|নিক্ষিপ্ত|আপেক্ষিক বেগ|বৃষ্টি.*ছাতা|projectile|plane motion|relative velocity|horizontal range|time of flight/i },
    { code: 'hm_probability', weight: 4, re: /সম্ভাবনা|বিস্তার পরিমাপ|পরিমিত ব্যবধান|ভেদাঙ্ক|বিভেদাঙ্ক|বর্জনশীল|অবর্জনশীল|স্বাধীন ঘটনা|বেইজের উপপাদ্য|ছক্কা|মুদ্রা|তাস|probability|standard deviation|variance|dispersion|mutually exclusive|bayes|dice|coin|deck of cards/i },
  ],

  biology: [
    // Paper 1 (Botany)
    { code: 'cell_biology', weight: 3, re: /মাইটোকন্ড্রিয়া|রাইবোসোম|গলগি|লাইসোসোম|ক্লোরোপ্লাস্ট|প্লাস্টিড|প্লাজমামেমব্রেন|ফ্লুইড মোজাইক|কোষ প্রাচীর|নিউক্লিয়াস|ক্রোমোসোম|DNA|RNA|রেপ্লিকেশন|ট্রান্সক্রিপশন|ট্রান্সলেশন|কোডন|mitochondria|ribosome|golgi|lysosome|chloroplast|plasma membrane|fluid mosaic|chromosome|transcription|translation|codon/i },
    { code: 'bio1_cell_division_core', weight: 4, re: /কোষ বিভাজন|মাইটোসিস|মায়োসিস|অ্যামাইটোসিস|প্রোফেজ|মেটাফেজ|অ্যানাফেজ|টেলোফেজ|ইন্টারফেজ|ক্রসিং ওভার|কায়াজমা|সিন্যাপসিস|বাইভ্যালেন্ট|সেল সাইকেল|cell division|mitosis|meiosis|amitosis|prophase|metaphase|anaphase|telophase|crossing over|chiasma|synapsis/i },
    { code: 'bio1_cell_chemistry_core', weight: 4, re: /কোষ রসায়ন|কার্বোহাইড্রেট|মনোস্যাকারাইড|ডাইস্যাকারাইড|পলিস্যাকারাইড|গ্লুকোজ|ফ্রুক্টোজ|সেলুলোজ|স্টার্চ|অ্যামিনো অ্যাসিড|পেপটাইড|লিপিড|ফসফোলিপিড|এনজাইম|কো-এনজাইম|অ্যাপোএনজাইম|carbohydrate|monosaccharide|polysaccharide|cellulose|amino acid|peptide|phospholipid|coenzyme|apoenzyme/i },
    { code: 'microorganisms', weight: 4, re: /অণুজীব|ভাইরাস|ব্যাকটেরিয়া|ব্যাকটেরিওফাজ|T2 ফাজ|ম্যালেরিয়া|প্লাজমোডিয়াম|ডেঙ্গু|হেপাটাইটিস|প্লাজমিড|ক্যাপসিড|virus|bacteria|bacteriophage|malaria|plasmodium|dengue|hepatitis|capsid/i },
    { code: 'plant_taxonomy_tissue', weight: 4, re: /শৈবাল|ছত্রাক|ইউলোথ্রিক্স|অ্যাগারিকাস|লাইকেন|মাইসেলিয়াম|হাইফা|স্পোর|জুস্পোর|পাইরিনয়েড|algae|fungi|ulothrix|agaricus|lichen|mycelium|hypha|zoospore|pyrenoid/i },
    { code: 'bio1_bryo_pterido_core', weight: 4, re: /ব্রায়োফাইটা|টেরিডোফাইটা|রিকসিয়া|টেরিস|মস|ফার্ন|রাইজয়েড|আর্কিগোনিয়াম|অ্যান্থেরিডিয়াম|সোরাস|প্রোথ্যালাস|সারসিনেট|bryophyta|pteridophyta|riccia|pteris|moss|fern|rhizoid|archegonium|antheridium|sorus|prothallus/i },
    { code: 'bio1_gymno_angio_core', weight: 4, re: /নগ্নবীজী|আবৃতবীজী|সাইকাস|পোয়েসি|মালভেসি|কোরালয়েড মূল|পুষ্পসংকেত|পুষ্পপ্রতীক|অমরাবিন্যাস|পুষ্পপত্রবিন্যাস|একবীজপত্রী|দ্বিবীজপত্রী|gymnosperm|angiosperm|cycas|poaceae|malvaceae|coralloid|floral formula|placentation|aestivation/i },
    { code: 'bio1_tissue_system_core', weight: 4, re: /ভাজক টিস্যু|স্থায়ী টিস্যু|এপিডার্মিস|স্টোমাটা|পত্ররন্ধ্র|জাইলেম|ফ্লোয়েম|ভাস্কুলার বান্ডল|ক্যাম্বিয়াম|ক্যাসপেরিয়ান|হাইডাথোড|ট্রাইকোম|meristem|epidermis|stomata|xylem|phloem|vascular bundle|cambium|casparian|hydathode/i },
    { code: 'botany', weight: 4, re: /উদ্ভিদ শারীরতত্ত্ব|সালোকসংশ্লেষণ|কেলভিন চক্র|হ্যাচ-স্ল্যাক|C3 উদ্ভিদ|C4 উদ্ভিদ|গ্লাইকোলাইসিস|ক্রেবস চক্র|ইলেকট্রন প্রবাহ|প্রস্বেদন|খনিজ লবণ পরিশোষণ|photosynthesis|calvin cycle|hatch-?slack|glycolysis|krebs cycle|transpiration|mineral absorption/i },
    { code: 'bio1_plant_reprod_core', weight: 4, re: /উদ্ভিদ প্রজনন|দ্বিনিষেক|পরাগায়ন|পরাগরেণু|ডিম্বক|ভ্রূণথলি|শস্য নিউক্লিয়াস|পার্থেনোজেনেসিস|অ্যাপোস্পোরি|অ্যাপোগ্যামি|কলম|double fertilization|pollination|pollen|ovule|embryo sac|endosperm|parthenogenesis|grafting/i },
    { code: 'bio1_biotechnology_core', weight: 4, re: /জীবপ্রযুক্তি|টিস্যু কালচার|এক্সপ্লান্ট|ক্যালাস|রিকম্বিন্যান্ট|রেস্ট্রিকশন এনজাইম|লাইগেজ|প্লাজমিড|ভেক্টর.*DNA|PCR|GMO|ইনসুলিন.*ই. কোলাই|জিন ক্লোনিং|জিনোম সিকোয়েন্সিং|biotechnology|tissue culture|explant|callus|recombinant|restriction enzyme|ligase|pcr|gmo|gene cloning/i },
    { code: 'bio1_ecology_core', weight: 4, re: /বাস্তুসংস্থান|বায়োম|জলজ উদ্ভিদ|মরুজ উদ্ভিদ|লবণাক্ত উদ্ভিদ|সুন্দরবন|ম্যানগ্রোভ|শ্বাসমূল|জরায়ুজ অঙ্কুরোদগম|ইন-সিটু|এক্স-সিটু|জীববৈচিত্র্য|রেড ডাটা বুক|ecology|biome|hydrophyte|xerophyte|halophyte|sundarbans|mangrove|pneumatophore|vivipary|in-?situ|ex-?situ|biodiversity/i },
    // Paper 2 (Zoology)
    { code: 'animal_diversity', weight: 4, re: /প্রাণীর শ্রেণিবিন্যাস|পর্ব|পরিফেরা|নিডারিয়া|প্লাটিহেলমিনথেস|নেমাটোডা|মলাস্কা|অ্যানেলিডা|আর্থ্রোপোডা|একাইনোডার্মাটা|কর্ডাটা|সিলোম|প্রতিসাম্যতা|নটোকর্ড|দ্বিপদ নামকরণ|porifera|cnidaria|platyhelminthes|nematoda|mollusca|annelida|arthropoda|echinodermata|chordata|coelom|notochord|symmetry/i },
    { code: 'bio2_animal_intro_core', weight: 4, re: /হাইড্রা|নিডোসাইট|নেমাটোসিস্ট|লুপিং|সমারসল্টিং|ঘাসফড়িং|ওমাটিডিয়াম|মালপিজিয়ান নালিকা|রুই মাছ|ভেনাস হার্ট|পটকা|বায়ুথলি|ফুলকা|hydra|cnidocyte|nematocyst|grasshopper|ommatidium|malpighian|rohu|labeo|venous heart|swim bladder/i },
    { code: 'digestion_circulation_respiration', weight: 4, re: /পরিপাক|লালাগ্রন্থি|পাকস্থলী|গ্যাস্ট্রিক|যকৃত|পিত্তরস|অগ্ন্যাশয়|ক্ষুদ্রান্ত্র|ভিলাই|পেপসিন|ট্রিপসিন|অ্যামাইলেজ|লাইপেজ|BMI|স্থূলতা|digestion|salivary|stomach|gastric|liver|bile|pancreas|villi|pepsin|trypsin|amylase|lipase|bmi/i },
    { code: 'bio2_blood_circ_core', weight: 4, re: /রক্ত|লোহিত রক্তকণিকা|শ্বেত রক্তকণিকা|অনুচক্রিকা|রক্ত তঞ্চন|হৃৎপিণ্ড|কার্ডিয়াক চক্র|পেসমেকার|SA নোড|AV নোড|রক্তচাপ|লসিকা|এনজিনা|হার্ট অ্যাটাক|ইসিজি|blood|erythrocyte|leukocyte|platelet|clotting|heart|cardiac cycle|pacemaker|sa node|lymph|angina|ecg/i },
    { code: 'bio2_respiration_core', weight: 4, re: /শ্বসনতন্ত্র|ফুসফুস|অ্যালভিওলাই|ট্রাকিয়া|ব্রঙ্কাস|ডায়াফ্রাম|সারফ্যাকট্যান্ট|হিমোগ্লোবিন|অক্সিহিমোগ্লোবিন|সাইনুসাইটিস|ওটাইটিস|বোর ক্রিয়া|respiratory|lungs|alveoli|trachea|bronchus|diaphragm|surfactant|hemoglobin|sinusitis|otitis/i },
    { code: 'bio2_excretion_core', weight: 4, re: /রেচন|বৃক্ক|নেফ্রন|গ্লোমেরুলাস|বোম্যানস ক্যাপসুল|হেনলির লুপ|মূত্র|অসমোরেগুলেশন|ADH|ডায়ালাইসিস|ইউরিয়া চক্র|অরনিথিন চক্র|excretion|kidney|nephron|glomerulus|bowman|loop of henle|urine|osmoregulation|dialysis|ornithine/i },
    { code: 'bio2_locomotion_core', weight: 4, re: /কঙ্কালতন্ত্র|অস্থি|তরুণাস্থি|হ্যাভারসিয়ান|কশেরুকা|পর্শুকা|করোটি|অস্থিসন্ধি|সাইনোভিয়াল|পেশি|অ্যাকটিন|মায়োসিন|সারকোমিয়ার|টেন্ডন|লিগামেন্ট|ফ্র্যাকচার|skeleton|bone|cartilage|haversian|vertebra|rib|skull|synovial|muscle|actin|myosin|sarcomere|tendon|ligament/i },
    { code: 'human_physiology', weight: 4, re: /স্নায়ুতন্ত্র|নিউরন|সিন্যাপস|মস্তিষ্ক|সেরিব্রাম|সেরিবেলাম|মেডুলা|করোটিক স্নায়ু|চোখ|রেটিনা|কর্নিয়া|কান|ককলিয়া|হরমোন|অন্তঃক্ষরা|পিটুইটারি|থাইরয়েড|অ্যাড্রেনাল|ইনসুলিন|গ্লুকাগন|nervous system|neuron|synapse|brain|cerebrum|cerebellum|cranial nerve|retina|cornea|cochlea|hormone|endocrine|pituitary|thyroid|adrenal/i },
    { code: 'bio2_human_reprod_core', weight: 4, re: /মানব.*প্রজনন|শুক্রাশয়|ডিম্বাশয়|শুক্রাণু|ডিম্বাণু|স্পার্মাটোজেনেসিস|উওজেনেসিস|রজঃচক্র|নিষেক|ব্লাস্টোসিস্ট|অমরা|প্লাসেন্টা|আইভিএফ|গর্ভনিরোধ|testis|ovary|sperm|ovum|spermatogenesis|oogenesis|menstrual|blastocyst|placenta|ivf/i },
    { code: 'bio2_immunity_core', weight: 4, re: /প্রতিরক্ষা|ইমিউনিটি|অ্যান্টিবডি|অ্যান্টিজেন|ইমিউনোগ্লোবুলিন|IgG|IgM|IgA|IgE|ফ্যাগোসাইটোসিস|ইন্টারফেরন|ম্যাক্রোফেজ|টি-লিম্ফোসাইট|বি-লিম্ফোসাইট|টিকা|ভ্যাকসিন|মেমোরি কোষ|immunity|antibody|antigen|immunoglobulin|phagocytosis|interferon|macrophage|lymphocyte|vaccine|memory cell/i },
    { code: 'genetics', weight: 4, re: /জিনতত্ত্ব|মেন্ডেল|অ্যালিল|ফিনোটাইপ|জিনোটাইপ|ব্যাকক্রস|টেস্টক্রস|অসম্পূর্ণ প্রকটতা|সমপ্রকটতা|লিথাল জিন|এপিস্ট্যাসিস|সেক্স-লিঙ্কড|বর্ণান্ধতা|হিমোফিলিয়া|রক্তের গ্রুপ|Rh ফ্যাক্টর|বিবর্তন|ডারউইন|ল্যামার্ক|mendel|allele|phenotype|genotype|epistasis|lethal gene|sex-?linked|hemophilia|color blindness|rh factor|evolution|darwin|lamarck/i },
    { code: 'bio2_animal_behavior_core', weight: 4, re: /প্রাণীর আচরণ|ট্যাক্সিস|রিফ্লেক্স|প্রতিবর্তী ক্রিয়া|সহজাত আচরণ|ইমপ্রিন্টিং|প্যাভলভ|সাপেক্ষ প্রতিবর্তী|পরার্থপরতা|মৌমাছি|ওয়াগল নৃত্য|মাইগ্রেশন|অপত্য লালন|animal behavior|taxis|reflex|instinct|imprinting|pavlov|altruism|honeybee|waggle dance|migration/i },
  ],

  ict: [
    { code: 'ict_networking', weight: 3, re: /বিশ্বগ্রাম|ভার্চুয়াল রিয়েলিটি|কৃত্রিম বুদ্ধিমত্তা|রোবোটিক্স|ক্রায়োসার্জারি|বায়োমেট্রিক্স|বায়োইনফরমেটিক্স|জেনেটিক ইঞ্জিনিয়ারিং|ন্যানোটেকনোলজি|global village|virtual reality|robotics|cryosurgery|biometrics|bioinformatics|nanotechnology/i },
    { code: 'ict_comm_networking_core', weight: 4, re: /ব্যান্ডউইথ|ডেটা ট্রান্সমিশন|সিনক্রোনাস|অ্যাসিনক্রোনাস|সিমপ্লেক্স|হাফ ডুপ্লেক্স|ফুল ডুপ্লেক্স|অপটিক্যাল ফাইবার|টুইস্টেড পেয়ার|কো-এক্সিয়াল|ওয়াইফাই|ব্লুটুথ|ওয়াইম্যাক্স|টপোলজি|বাস টপোলজি|স্টার টপোলজি|রিং টপোলজি|মেশ টপোলজি|রাউটার|সুইচ|হাব|গেটওয়ে|ক্লাউড কম্পিউটিং|bandwidth|synchronous|asynchronous|optical fiber|coaxial|topology|router|cloud computing/i },
    { code: 'ict_number_logic', weight: 4, re: /বাইনারি|অক্টাল|হেক্সাডেসিমাল|সংখ্যা পদ্ধতি|২-এর পরিপূরক|বিসিডি|ASCII|ইউনিকোড|বুলিয়ান|ডি-মরগান|লজিক গেট|NAND|NOR|XOR|XNOR|অ্যাডার|এনকোডার|ডিকোডার|রেজিস্টার|কাউন্টার|ফ্লিপ-ফ্লপ|binary|octal|hexadecimal|2'?s complement|unicode|boolean|de morgan|logic gate|adder|encoder|decoder|flip-?flop/i },
    { code: 'ict_web_c_db', weight: 4, re: /HTML|হাইপারলিংক|ওয়েবসাইট|ওয়েবপেজ|ব্রাউজার|আইপি অ্যাড্রেস|ডোমেইন|URL|HTTP|DNS|<table>|<tr>|<td>|<a href|<img>|<ul>|<ol>|<h1>|CSS|web design|hyperlink|domain name/i },
    { code: 'ict_programming_c_core', weight: 4, re: /প্রোগ্রামিং|অ্যালগরিদম|ফ্লোচার্ট|কম্পাইলার|ইন্টারপ্রেটার|অ্যাসেম্বলার|সি ভাষা|printf|scanf|#include|int main|for\s*\(|while\s*\(|if\s*\(|switch|array|অ্যারে|লুপ|চলক|ডেটা টাইপ|algorithm|flowchart|compiler|interpreter|c programming|variable|loop/i },
    { code: 'ict_database_sql_core', weight: 4, re: /ডেটাবেজ|RDBMS|SQL|SELECT |INSERT |UPDATE |DELETE |PRIMARY KEY|FOREIGN KEY|প্রাইমারি কী|ফরেন কী|কম্পোজিট কী|নরমালাইজেশন|সর্টিং|ইনডেক্সিং|রিলেশন|এনক্রিপশন|database|normalization|indexing|encryption|query/i },
  ],
};

// Fallback catch-all topic IDs from historical bulk imports where we accept any score >= 1
const FALLBACK_TOPIC_IDS = new Set([40, 51, 24, 60, 1, 76, 70]);

async function main() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  // Load current subject -> topic lookup
  const { rows: topicRows } = await client.query(`
    SELECT s.id AS subject_id, s.code AS subject_code, c.id AS chapter_id, c.paper, c.name AS chapter_name,
           t.id AS topic_id, t.code AS topic_code, t.name AS topic_name
    FROM content.subjects s
    JOIN content.chapters c ON c.subject_id = s.id
    JOIN content.topics t ON t.chapter_id = c.id
    ORDER BY s.id, c.paper NULLS LAST, c.sort_order, t.sort_order
  `);

  const topicByCode = new Map();
  const topicMeta = new Map();
  for (const r of topicRows) {
    topicByCode.set(`${r.subject_code}:${r.topic_code}`, r.topic_id);
    topicMeta.set(r.topic_id, r);
  }

  // Verify every rule references an existing topic
  for (const [subj, rules] of Object.entries(RULES)) {
    for (const rule of rules) {
      const tid = topicByCode.get(`${subj}:${rule.code}`);
      if (!tid) {
        throw new Error(`Rule topic not found in DB: ${subj}:${rule.code}`);
      }
      rule.topicId = tid;
    }
  }

  const subjectsToProcess = Object.keys(RULES);
  const { rows: questions } = await client.query(`
    SELECT q.id, q.topic_id, s.code AS subject_code, q.stem, q.explanation
    FROM content.questions q
    JOIN content.topics t ON t.id = q.topic_id
    JOIN content.chapters c ON c.id = t.chapter_id
    JOIN content.subjects s ON s.id = c.subject_id
    WHERE s.code = ANY($1::text[])
  `, [subjectsToProcess]);

  console.log(`Loaded ${questions.length} questions across [${subjectsToProcess.join(', ')}]`);

  const updates = []; // { id, oldTopicId, newTopicId }
  const afterCounts = new Map();
  const beforeCounts = new Map();
  const samples = new Map();

  for (const q of questions) {
    beforeCounts.set(q.topic_id, (beforeCounts.get(q.topic_id) || 0) + 1);
    const rules = RULES[q.subject_code];
    const haystack = `${q.stem || ''}\n${q.explanation || ''}`;

    let bestTopicId = q.topic_id;
    let bestScore = 0;
    let currentScore = 0;

    for (const rule of rules) {
      if (rule.re.test(haystack)) {
        // Count how many distinct matches appear (capped at 3) to break ties cleanly
        const gRe = new RegExp(rule.re.source, 'gi');
        const matches = haystack.match(gRe);
        const score = rule.weight * Math.min(3, matches ? matches.length : 1);
        if (rule.topicId === q.topic_id) currentScore = Math.max(currentScore, score);
        if (score > bestScore) {
          bestScore = score;
          bestTopicId = rule.topicId;
        }
      }
    }

    const isFallback = FALLBACK_TOPIC_IDS.has(q.topic_id);
    const shouldMove =
      bestTopicId !== q.topic_id &&
      (isFallback ? bestScore >= 2 : bestScore >= currentScore + 3);

    const finalTopicId = shouldMove ? bestTopicId : q.topic_id;
    if (shouldMove) {
      updates.push({ id: q.id, oldTopicId: q.topic_id, newTopicId: finalTopicId });
      if (!samples.has(finalTopicId)) samples.set(finalTopicId, []);
      if (samples.get(finalTopicId).length < 2) {
        samples.get(finalTopicId).push((q.stem || '').replace(/\s+/g, ' ').slice(0, 72));
      }
    }
    afterCounts.set(finalTopicId, (afterCounts.get(finalTopicId) || 0) + 1);
  }

  console.log(`\nMode: ${APPLY ? 'APPLY' : 'DRY-RUN'}`);
  console.log(`Questions to reclassify: ${updates.length} / ${questions.length}\n`);

  console.log('=== BEFORE vs AFTER BY SUBJECT -> PAPER -> CHAPTER ===');
  for (const r of topicRows) {
    if (!RULES[r.subject_code]) continue;
    const b = beforeCounts.get(r.topic_id) || 0;
    const a = afterCounts.get(r.topic_id) || 0;
    const p = r.paper ? `P${r.paper}` : '--';
    console.log(
      `${r.subject_code.padEnd(18)} ${p} | ${r.chapter_name.slice(0, 42).padEnd(42)} | T#${String(r.topic_id).padStart(3)} | ${String(b).padStart(6)} -> ${String(a).padStart(6)}`
    );
  }

  if (APPLY && updates.length > 0) {
    console.log('\nApplying updates in batches...');
    await client.query('BEGIN');
    try {
      for (let i = 0; i < updates.length; i += BATCH_SIZE) {
        const slice = updates.slice(i, i + BATCH_SIZE);
        const ids = slice.map((u) => u.id);
        const tids = slice.map((u) => u.newTopicId);
        await client.query(`
          UPDATE content.questions q
          SET topic_id = u.new_topic_id, updated_at = now()
          FROM unnest($1::uuid[], $2::int[]) AS u(id, new_topic_id)
          WHERE q.id = u.id
        `, [ids, tids]);
        await client.query(`
          UPDATE assessment.question_versions v
          SET topic_id = u.new_topic_id
          FROM unnest($1::uuid[], $2::int[]) AS u(id, new_topic_id)
          WHERE v.question_id = u.id
        `, [ids, tids]);
      }
      await client.query('COMMIT');
      console.log(`Committed ${updates.length} question reclassifications across content.questions & assessment.question_versions!`);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } else if (!APPLY) {
    console.log('\nDry-run complete. Re-run with --apply to write changes.');
  }

  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
