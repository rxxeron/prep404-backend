#!/usr/bin/env node
/**
 * Splits questions within each multi-topic HSC chapter into single-concept atomic topics.
 * Strictly intra-chapter (never moves a question to a different chapter).
 */
import fs from 'node:fs';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const exportIdx = process.argv.indexOf('--export');
const EXPORT_PATH = exportIdx >= 0 ? process.argv[exportIdx + 1] : null;

const SUBTOPIC_RULES = {
  // Physics P1
  phys1_measurement_vectors: [
    { code: 'phys1_error_analysis', re: /ত্রুটি|শতকরা ত্রুটি|error|uncertainty|significant figure/i },
    { code: 'phys1_instruments_errors', re: /স্লাইড ক্যালিপার্স|স্ক্রু গজ|ভার্নিয়ার|লঘিষ্ঠ গণন|পিচ|vernier|screw gauge|least count/i },
  ],
  phys1_vectors: [
    { code: 'phys1_vectors_calculus', re: /গ্রেডিয়েন্ট|ডাইভারজেন্স|কার্ল|সলিনয়ডাল|অঘূর্ণনশীল|gradient|divergence|curl|\\nabla/i },
    { code: 'phys1_vectors_cross', re: /ক্রস গুণ|ভেক্টর গুণ|সামান্তরিকের ক্ষেত্রফল|ত্রিভুজের ক্ষেত্রফল|সমান্তরাল.*ভেক্টর|cross product|\\times.*\\hat/i },
    { code: 'phys1_vectors_products', re: /ডট গুণ|স্কেলার গুণ|লম্ব ভেক্টর|অভিক্ষেপ|dot product|scalar product|\\cdot/i },
  ],
  phys1_mechanics_gravitation: [
    { code: 'phys1_projectiles', re: /প্রাস|উড্ডয়নকাল|সর্বাধিক উচ্চতা|আনুভূমিক পাল্লা|নিক্ষেপণ কোণ|projectile|range|time of flight/i },
  ],
  phys1_newtonian_mechanics: [
    { code: 'phys1_centripetal', re: /কেন্দ্রমুখী|কেন্দ্রবিমুখী|ব্যাংকিং|centripetal|centrifugal|banking/i },
    { code: 'phys1_rotational_torque', re: /জড়তার ভ্রামক|চক্রগতির ব্যাসার্ধ|টর্ক|কৌণিক ভরবেগ|কৌণিক বেগ|moment of inertia|gyration|torque|angular momentum/i },
    { code: 'phys1_momentum_friction', re: /ভরবেগ|বলের ঘাত|সংঘর্ষ|ঘর্ষণ|momentum|impulse|collision|friction/i },
  ],
  phys1_work_energy_power: [
    { code: 'phys1_power_efficiency', re: /ক্ষমতা|কর্মদক্ষতা|অশ্বক্ষমতা|ওয়াট|পাম্প|কুয়া|power|efficiency|horsepower|watt|pump/i },
    { code: 'phys1_kinetic_potential', re: /গতিশক্তি|বিভব শক্তি|স্থিতি শক্তি|kinetic energy|potential energy/i },
  ],
  phys1_gravitation: [
    { code: 'phys1_satellites', re: /কৃত্রিম উপগ্রহ|ভূ-স্থির|কক্ষপথ|কেপলার|satellite|geostationary|orbital|kepler/i },
    { code: 'phys1_satellites_escape', re: /মুক্তিবেগ|escape velocity/i },
  ],
  phys1_matter_waves_gas: [
    { code: 'phys1_viscosity', re: /সান্দ্রতা|স্টোকস|প্রান্তিক বেগ|বার্নোলি|viscosity|stokes|terminal velocity|bernoulli/i },
    { code: 'phys1_surface_viscosity', re: /পৃষ্ঠটান|পৃষ্ঠশক্তি|কৈশিক|স্পর্শ কোণ|surface tension|capillary/i },
  ],
  phys1_periodic_motion: [
    { code: 'phys1_spring_oscillation', re: /স্প্রিং|spring/i },
    { code: 'phys1_pendulum_spring', re: /সরল দোলক|সেকেন্ড দোলক|পাহাড়ের উচ্চতা|pendulum/i },
  ],
  phys1_waves: [
    { code: 'phys1_beats_doppler', re: /বিট|স্বরকম্প|ডপলার|সুরশলাকা|beat|doppler|tuning fork/i },
    { code: 'phys1_sound_doppler', re: /তীব্রতা লেভেল|ডেসিবেল|শব্দের বেগ|decibel|intensity|sound/i },
    { code: 'phys1_standing_waves', re: /স্থির তরঙ্গ|নিস্পন্দ|সুস্পন্দ|অর্গান নল|standing wave|node|antinode|organ pipe/i },
  ],
  phys1_ideal_gas: [
    { code: 'phys1_humidity_dew', re: /শিশিরাঙ্ক|আপেক্ষিক আর্দ্রতা|সম্পৃক্ত বাষ্প|হাইগ্রোমিটার|dew point|humidity|hygrometer/i },
    { code: 'phys1_rms_kinetic', re: /মূল গড় বর্গবেগ|গড় মুক্ত পথ|স্বাধীনতার মাত্রা|বোল্টজম্যান|rms|mean free path|degrees of freedom|boltzmann/i },
  ],
  // Physics P2
  phys2_thermodynamics: [
    { code: 'phys2_entropy', re: /এনট্রপি|entropy/i },
    { code: 'phys2_carnot_entropy', re: /কার্নো|তাপ ইঞ্জিন|কর্মদক্ষতা|রেফ্রিজারেটর|carnot|heat engine|efficiency|refrigerator/i },
    { code: 'phys2_isothermal_adiabatic', re: /সমোষ্ণ|রুদ্ধতাপীয়|সমচাপ|সমআয়তন|isothermal|adiabatic|isobaric|isochoric/i },
  ],
  phys2_electricity_magnetism: [
    { code: 'phys2_capacitors_gauss', re: /ধারক|ধারকত্ব|ফ্যারাড|ডাইইলেকট্রিক|পরাভৈদ্যুতিক|capacitor|capacitance|farad|dielectric/i },
    { code: 'phys2_electric_potential', re: /তড়িৎ বিভব|বিভব পার্থক্য|ইলেকট্রন ভোল্ট|electric potential|potential difference|volt/i },
  ],
  phys2_current_electricity: [
    { code: 'phys2_ammeter_voltmeter', re: /শান্ট|অ্যামিটার|ভোল্টমিটার|গ্যালভানোমিটার|shunt|ammeter|voltmeter|galvanometer/i },
    { code: 'phys2_kirchhoff_bridges', re: /কার্শফ|হুইটস্টোন|মিটার ব্রিজ|পটেনশিওমিটার|kirchhoff|wheatstone|meter bridge|potentiometer/i },
  ],
  phys2_magnetism: [
    { code: 'phys2_earth_magnetism', re: /ভূ-চুম্বক|বিনতি|বিচ্যুতি|প্যারাচৌম্বক|ডায়াচৌম্বক|ফেরোচৌম্বক|হিস্টেরেসিস|earth.*magnet|dip angle|declination|ferromagnetic|paramagnetic|diamagnetic/i },
  ],
  phys2_em_induction: [
    { code: 'phys2_transformers', re: /ট্রান্সফরমার|transformer/i },
    { code: 'phys2_ac_transformers', re: /পরিবর্তী প্রবাহ|ডায়নামো|জেনারেটর|rms|শীর্ষ মান|alternating current|dynamo|generator|peak value/i },
  ],
  phys2_optics: [
    { code: 'phys2_prisms_instruments', re: /প্রিজম|অণুবীক্ষণ|দূরবীক্ষণ|বিচ্যুতি কোণ|prism|microscope|telescope/i },
    { code: 'phys2_lenses_prisms', re: /লেন্স|ডায়াপ্টার|মায়োপিয়া|হাইপারমেট্রোপিয়া|lens|diopter|myopia/i },
  ],
  phys2_physical_optics: [
    { code: 'phys2_polarization', re: /সমবর্তন|ব্রুস্টার|পোলারয়েড|polarization|brewster|polaroid/i },
    { code: 'phys2_diffraction_polar', re: /অপবর্তন|গ্রেটিং|diffraction|grating/i },
  ],
  phys2_modern_semiconductors: [
    { code: 'phys2_compton_debroglie', re: /কম্পটন|ডি-ব্রগলি|হাইজেনবার্গ|এক্স-রে|compton|de broglie|heisenberg|x-?ray/i },
    { code: 'phys2_photoelectric_compton', re: /ফটোতড়িৎ|আলোক-তড়িৎ|কার্য অপেক্ষক|সূচন কম্পাঙ্ক|photoelectric|work function|threshold/i },
  ],
  phys2_atomic_nuclear: [
    { code: 'phys2_nuclear_reactions', re: /ফিশন|ফিউশন|ভর ত্রুটি|বন্ধন শক্তি|নিউক্লীয়|fission|fusion|mass defect|binding energy|nuclear/i },
    { code: 'phys2_radioactivity_nuclear', re: /তেজস্ক্রিয়|অর্ধায়ু|গড় আয়ু|ক্ষয় ধ্রুবক|আলফা|বিটা|গামা|radioactiv|half-?life|decay/i },
  ],
  phys2_semiconductors: [
    { code: 'phys2_logic_gates', re: /লজিক গেট|বুলিয়ান|NAND|NOR|XOR|AND গেট|OR গেট|logic gate|boolean/i },
    { code: 'phys2_transistors_logic', re: /ট্রানজিস্টর|বিবর্ধক|transistor|amplifier/i },
  ],
  // Chemistry
  chem1_qualitative: [
    { code: 'chem1_ion_chromatography', re: /ক্রোমাটোগ্রাফি|পাতন|কেলাসন|শিখা পরীক্ষা|নেসলার|chromatography|distillation|crystallization|flame test|nessler/i },
    { code: 'qualitative_analysis', re: /দ্রাব্যতা|আয়নিক গুণফল|সমআয়ন|অধঃক্ষেপ|solubility|k_?sp|common ion|precipitate/i },
    { code: 'chem1_quantum_orbitals', re: /কোয়ান্টাম সংখ্যা|অরবিটাল|আউফবাউ|হুন্ড|পাউলি|quantum number|orbital|aufbau|hund|pauli/i },
  ],
  chem1_periodic_bonding: [
    { code: 'chem1_hybridization_vsepr', re: /সংকরায়ন|হাইব্রিডাইজেশন|VSEPR|sp3|sp2|hybridization/i },
    { code: 'chem1_chemical_bonds', re: /হাইড্রোজেন বন্ধন|সমযোজী|আয়নিক বন্ধন|সন্নিবেশ|ভ্যান্ডারওয়ালস|ফাজান|hydrogen bond|covalent|coordinate|van der waals|fajan/i },
  ],
  chem1_chemical_changes: [
    { code: 'chem1_thermochemistry', re: /তাপরসায়ন|হেসের সূত্র|এনথালপি|প্রশমন তাপ|দহন তাপ|গঠন তাপ|enthalpy|hess|thermochem|heat of/i },
    { code: 'chem1_ph_buffers', re: /pH|pOH|বাফার|অসওয়াল্ড|লঘুকরণ|pKa|pKb|buffer|ostwald/i },
  ],
  chem1_vocational: [
    { code: 'chem1_colloids_toiletries', re: /কলয়েড|সাসপেনশন|ইমালশন|টয়লেট্রিজ|ক্লিনার|ক্রিম|পাউডার|colloid|suspension|emulsion|toiletries|cleaner|cream/i },
  ],
  chem2_environmental: [
    { code: 'chem2_water_atmosphere', re: /BOD|COD|DO|TDS|আর্সেনিক|খরতা|এসিড বৃষ্টি|ওজোন|গ্রিনহাউস|water|hardness|acid rain|ozone|greenhouse/i },
    { code: 'chem2_acid_base_water', re: /ব্রনস্টেড|লুইস এসিড|অনুবন্ধী|bronsted|lewis acid|conjugate/i },
  ],
  chem2_organic: [
    { code: 'chem2_polymers', re: /পলিমার|নাইলন|পলিথিন|পিভিসি|ব্যাকলাইট|রাবার|polymer|nylon|polythene|pvc|bakelite/i },
    { code: 'chem2_acids_amines', re: /কার্বক্সিলিক|অ্যামিন|অ্যামাইড|এস্টার|হফম্যান|ডায়াজোনিয়াম|carboxylic|amine|amide|ester|hofmann|diazonium/i },
    { code: 'chem2_carbonyls', re: /অ্যালডিহাইড|কিটোন|টলেন|ফেলিং|ক্যানিজারো|অ্যালডল|হ্যালোফর্ম|আয়োডোফর্ম|aldehyde|ketone|tollens|fehling|cannizzaro|aldol|haloform|iodoform/i },
    { code: 'chem2_aromatic_benzene', re: /বেনজিন|অ্যারোমেটিক|হাকেল|ফ্রিডেল-ক্রাফট|টলুইন|নাইট্রেশন|benzene|aromatic|huckel|friedel-?crafts|toluene/i },
  ],
  chem2_quantitative_electrochem: [
    { code: 'chem2_redox_beer', re: /জারণ সংখ্যা|জারণ-বিজারণ|আয়োডোমিতি|আয়োডিমিতি|বিয়ার-ল্যাম্বার্ট|oxidation number|redox|iodometr|beer-?lambert/i },
    { code: 'chem2_titrations', re: /টাইট্রেশন|নির্দেশক|ফেনলফথ্যালিন|মিথাইল অরেঞ্জ|প্রাইমারি স্ট্যান্ডার্ড|titration|indicator|phenolphthalein|methyl orange/i },
  ],
  chem2_electrochemistry: [
    { code: 'chem2_nernst_cells', re: /নার্নস্ট|তড়িৎদ্বার বিভব|গ্যালভানিক|ড্যানিয়েল|লবণ সেতু|ফুয়েল সেল|লিথিয়াম|nernst|electrode potential|galvanic|daniell|salt bridge|fuel cell|lithium/i },
  ],
  chem2_economic: [
    { code: 'chem2_cement_ceramics', re: /সিমেন্ট|পোর্টল্যান্ড|কাচ|সিরামিক|পাল্প|কাগজ|চামড়া|ট্যানিং|cement|ceramic|pulp|paper|tanning/i },
  ],
  // Higher Math
  hm1_matrices_determinants: [
    { code: 'hm1_determinants_cramer', re: /নির্ণায়ক|অনুরাশি|সহগুণক|ক্রেমার|determinant|minor|cofactor|cramer/i },
    { code: 'hm1_inverse_matrix', re: /বিপরীত ম্যাট্রিক্স|ব্যতিক্রমী|অব্যতিক্রমী|inverse|singular|adjoint/i },
  ],
  hm1_vectors: [
    { code: 'hm1_vectors_cross', re: /ক্রস|ক্ষেত্রফল|cross|\\times/i },
    { code: 'hm1_vectors_products', re: /ডট|লম্ব|dot|\\cdot/i },
  ],
  hm1_straight_lines_circles: [
    { code: 'hm1_locus', re: /সঞ্চারপথ|locus/i },
    { code: 'hm1_line_equations', re: /সরলরেখা|ঢাল|লম্ব রেখা|সমান্তরাল রেখা|ছেদবিন্দু|straight line|slope|perpendicular|parallel/i },
  ],
  hm1_circles: [
    { code: 'hm1_circle_chords', re: /জ্যা|সাধারণ জ্যা|chord/i },
    { code: 'hm1_circle_tangents', re: /স্পর্শক|অভিলম্ব|tangent|normal/i },
  ],
  hm1_permutations_trigonometry: [
    { code: 'hm1_combinations', re: /সমাবেশ|নির্বাচন|কমিটি|combination|select|committee|nCr|\^nC_r/i },
  ],
  hm1_associated_angles: [
    { code: 'hm1_triangle_laws', re: /সাইন সূত্র|কোসাইন সূত্র|ত্রিভুজ|sine rule|cosine rule|triangle/i },
    { code: 'hm1_multiple_angles', re: /2A|3A|A\/2|গুণিতক|উপগুণিতক|multiple|submultiple/i },
  ],
  hm1_functions_graphs: [
    { code: 'hm1_inverse_functions', re: /বিপরীত ফাংশন|সংযোজিত|এক-এক|সার্বিক|inverse function|bijective|one-?to-?one|f\^\{?-1\}?|fog|gof/i },
  ],
  hm1_calculus: [
    { code: 'hm1_maxima_minima', re: /গুরুমান|লঘুমান|চরমমান|স্পর্শকের ঢাল|maxima|minima|tangent/i },
    { code: 'hm1_derivatives_maxima', re: /অন্তরীকরণ|অন্তরক|dy\/dx|\\frac\{d\}\{dx\}|derivative/i },
  ],
  hm1_integration: [
    { code: 'hm1_area_curves', re: /ক্ষেত্রফল|আবদ্ধ|area/i },
    { code: 'hm1_definite_area', re: /নির্দিষ্ট যোগজ|\\int_\{?0|\\int_\{?-|\\int_\{?\\pi|definite/i },
  ],
  hm2_complex_polynomials: [
    { code: 'hm2_absolute_value', re: /পরমমান|absolute value|\|x/i },
  ],
  hm2_complex_numbers: [
    { code: 'hm2_roots_unity', re: /এককের ঘনমূল|ডি-ময়ভার|\\omega|omega|cube root|de moivre/i },
  ],
  hm2_polynomials: [
    { code: 'hm2_cubic_roots', re: /ত্রিঘাত|বহুপদী|cubic|polynomial/i },
  ],
  hm2_conics_inverse_trig: [
    { code: 'hm2_hyperbola', re: /অধিবৃত্ত|অসীমতট|hyperbola|asymptote/i },
    { code: 'hm2_ellipse_hyperbola', re: /উপবৃত্ত|ellipse/i },
  ],
  hm2_probability: [
    { code: 'hm2_dispersion', re: /পরিমিত ব্যবধান|ভেদাঙ্ক|বিভেদাঙ্ক|বিস্তার পরিমাপ|standard deviation|variance|dispersion/i },
  ],
  // Biology
  bio1_cell_microorganisms: [
    { code: 'bio1_dna_rna_protein', re: /DNA|RNA|রেপ্লিকেশন|ট্রান্সক্রিপশন|ট্রান্সলেশন|কোডন|নিউক্লিওটাইড|replication|transcription|translation|codon/i },
  ],
  bio1_cell_division: [
    { code: 'bio1_meiosis', re: /মায়োসিস|ক্রসিং ওভার|কায়াজমা|সিন্যাপসিস|বাইভ্যালেন্ট|meiosis|crossing over|chiasma|synapsis/i },
  ],
  bio1_cell_chemistry: [
    { code: 'bio1_proteins_enzymes', re: /প্রোটিন|অ্যামিনো অ্যাসিড|পেপটাইড|এনজাইম|protein|amino acid|peptide|enzyme/i },
  ],
  bio1_microorganisms: [
    { code: 'bio1_malaria_diseases', re: /ম্যালেরিয়া|প্লাজমোডিয়াম|malaria|plasmodium/i },
    { code: 'bio1_bacteria', re: /ব্যাকটেরিয়া|প্লাজমিড|কলেরা|টাইফয়েড|bacteria|plasmid|cholera/i },
  ],
  bio1_botany_taxonomy_tissue: [
    { code: 'bio1_fungi', re: /ছত্রাক|অ্যাগারিকাস|মাইসেলিয়াম|হাইফা|লাইকেন|fungi|agaricus|mycelium|hypha|lichen/i },
  ],
  bio1_physiology_biotech: [
    { code: 'bio1_respiration_transpiration', re: /শ্বসন|গ্লাইকোলাইসিস|ক্রেবস|প্রস্বেদন|খনিজ লবণ|অভিস্রবণ|respiration|glycolysis|krebs|transpiration/i },
  ],
  bio2_animal_intro: [
    { code: 'bio2_rohu_fish', re: /রুই মাছ|পটকা|ফুলকা|ভেনাস হার্ট|বায়ুথলি|rohu|labeo|swim bladder|venous heart/i },
    { code: 'bio2_grasshopper_rohu', re: /ঘাসফড়িং|ওমাটিডিয়াম|মালপিজিয়ান|grasshopper|ommatidium|malpighian/i },
  ],
  bio2_blood_circulation: [
    { code: 'bio2_heart_cardiac', re: /হৃৎপিণ্ড|কার্ডিয়াক|পেসমেকার|SA নোড|AV নোড|ধমনী|শিরা|রক্তচাপ|ইসিজি|heart|cardiac|pacemaker|artery|vein|ecg/i },
  ],
  bio2_locomotion: [
    { code: 'bio2_muscles', re: /পেশি|অ্যাকটিন|মায়োসিন|সারকোমিয়ার|টেন্ডন|লিগামেন্ট|অস্থিসন্ধি|সাইনোভিয়াল|muscle|actin|myosin|sarcomere|tendon|ligament|joint|synovial/i },
  ],
  bio2_coordination: [
    { code: 'bio2_endocrine_hormones', re: /হরমোন|অন্তঃক্ষরা|পিটুইটারি|থাইরয়েড|অ্যাড্রেনাল|ইনসুলিন|গ্লুকাগন|hormone|endocrine|pituitary|thyroid|adrenal|insulin/i },
  ],
  bio2_genetics_evolution: [
    { code: 'bio2_evolution', re: /বিবর্তন|ডারউইন|ল্যামার্ক|প্রাকৃতিক নির্বাচন|জীবাশ্ম|evolution|darwin|lamarck|natural selection|fossil/i },
  ],
};

async function main() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  const { rows: topics } = await client.query(`
    SELECT c.id AS chapter_id, c.code AS chapter_code, c.name AS chapter_name,
           t.id AS topic_id, t.code AS topic_code, t.name AS topic_name
    FROM content.chapters c
    JOIN content.topics t ON t.chapter_id = c.id
    WHERE c.code = ANY($1::text[])
    ORDER BY c.id, t.sort_order, t.id
  `, [Object.keys(SUBTOPIC_RULES)]);

  const topicByChapterAndCode = new Map();
  const primaryTopicByChapter = new Map();
  for (const r of topics) {
    topicByChapterAndCode.set(`${r.chapter_code}:${r.topic_code}`, r.topic_id);
    if (!primaryTopicByChapter.has(r.chapter_code)) {
      primaryTopicByChapter.set(r.chapter_code, r.topic_id);
    }
  }

  for (const [chCode, rules] of Object.entries(SUBTOPIC_RULES)) {
    for (const rule of rules) {
      const tid = topicByChapterAndCode.get(`${chCode}:${rule.code}`);
      if (!tid) throw new Error(`Subtopic missing in DB: ${chCode}:${rule.code}`);
      rule.topicId = tid;
    }
  }

  const { rows: questions } = await client.query(`
    SELECT q.id, q.topic_id, c.code AS chapter_code, q.stem, q.explanation
    FROM content.questions q
    JOIN content.topics t ON t.id = q.topic_id
    JOIN content.chapters c ON c.id = t.chapter_id
    WHERE c.code = ANY($1::text[])
  `, [Object.keys(SUBTOPIC_RULES)]);

  const updates = [];
  const counts = new Map();
  for (const q of questions) {
    const rules = SUBTOPIC_RULES[q.chapter_code] || [];
    const text = `${q.stem || ''}\n${q.explanation || ''}`;
    let target = primaryTopicByChapter.get(q.chapter_code) || q.topic_id;
    for (const rule of rules) {
      if (rule.re.test(text)) {
        target = rule.topicId;
        break;
      }
    }
    if (target !== q.topic_id) {
      updates.push([q.id, target]);
    }
    counts.set(target, (counts.get(target) || 0) + 1);
  }

  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY-RUN'} | Moving ${updates.length} / ${questions.length} questions into atomic topics`);
  for (const r of topics) {
    console.log(`${r.chapter_name.slice(0, 36).padEnd(36)} | ${r.topic_name.slice(0, 32).padEnd(32)} | ${counts.get(r.topic_id) || 0}`);
  }

  if (APPLY && updates.length > 0) {
    await client.query('BEGIN');
    for (let i = 0; i < updates.length; i += 5000) {
      const slice = updates.slice(i, i + 5000);
      await client.query(`
        UPDATE content.questions q
        SET topic_id = u.tid, updated_at = now()
        FROM unnest($1::uuid[], $2::int[]) AS u(id, tid)
        WHERE q.id = u.id
      `, [slice.map((x) => x[0]), slice.map((x) => x[1])]);
    }
    await client.query('COMMIT');
    if (EXPORT_PATH) {
      fs.writeFileSync(EXPORT_PATH, updates.map((u) => JSON.stringify(u)).join('\n') + '\n');
    }
    console.log(`Committed ${updates.length} atomic topic updates.`);
  }

  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
