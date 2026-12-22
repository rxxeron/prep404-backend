#!/usr/bin/env node
/**
 * Splits questions within each multi-topic HSC chapter into their exact granular sub-topics.
 * Strictly intra-chapter (never moves a question to a different chapter).
 *
 * Usage:
 *   node scripts/split_chapter_subtopics.mjs --dry-run
 *   node scripts/split_chapter_subtopics.mjs --apply --export /tmp/subtopic_pairs.ndjson
 */
import fs from 'node:fs';
import pg from 'pg';

const APPLY = process.argv.includes('--apply');
const exportIdx = process.argv.indexOf('--export');
const EXPORT_PATH = exportIdx >= 0 ? process.argv[exportIdx + 1] : null;

// Intra-chapter sub-topic matching rules: chapter_code -> [{ code, re }]
// Questions matching a secondary sub-topic regex move to that sub-topic; others remain on the primary topic.
const SUBTOPIC_RULES = {
  // Physics P1
  phys1_measurement_vectors: [
    { code: 'phys1_instruments_errors', re: /স্লাইড ক্যালিপার্স|স্ক্রু গজ|ভার্নিয়ার|ত্রুটি|লঘিষ্ঠ গণন|পিচ|vernier|screw gauge|error|uncertainty|significant figure|least count/i },
  ],
  phys1_vectors: [
    { code: 'phys1_vectors_calculus', re: /গ্রেডিয়েন্ট|ডাইভারজেন্স|কার্ল|সলিনয়ডাল|অঘূর্ণনশীল|gradient|divergence|curl|solenoidal|irrotational|\\nabla/i },
    { code: 'phys1_vectors_products', re: /ডট গুণ|ক্রস গুণ|স্কেলার গুণ|ভেক্টর গুণ|লম্ব ভেক্টর|সমান্তরাল.*ভেক্টর|সামান্তরিকের ক্ষেত্রফল|dot product|cross product|\\cdot|\\times.*\\hat/i },
  ],
  phys1_mechanics_gravitation: [
    { code: 'phys1_projectiles', re: /প্রাস|উড্ডয়নকাল|সর্বাধিক উচ্চতা|আনুভূমিক পাল্লা|নিক্ষেপণ কোণ|projectile|range|time of flight|max.*height/i },
  ],
  phys1_newtonian_mechanics: [
    { code: 'phys1_rotational_torque', re: /জড়তার ভ্রামক|চক্রগতির ব্যাসার্ধ|টর্ক|কৌণিক ভরবেগ|কৌণিক বেগ|কেন্দ্রমুখী|কেন্দ্রবিমুখী|ব্যাংকিং|moment of inertia|radius of gyration|torque|angular momentum|centripetal|banking/i },
  ],
  phys1_work_energy_power: [
    { code: 'phys1_power_efficiency', re: /ক্ষমতা|কর্মদক্ষতা|অশ্বক্ষমতা|ওয়াট|পাম্প|কুয়া|স্প্রিং|power|efficiency|horsepower|watt|pump|spring/i },
  ],
  phys1_gravitation: [
    { code: 'phys1_satellites_escape', re: /মুক্তিবেগ|কৃত্রিম উপগ্রহ|ভূ-স্থির|কক্ষপথ|কেপলার|escape velocity|satellite|geostationary|orbital|kepler/i },
  ],
  phys1_matter_waves_gas: [
    { code: 'phys1_surface_viscosity', re: /পৃষ্ঠটান|পৃষ্ঠশক্তি|কৈশিক|স্পর্শ কোণ|সান্দ্রতা|স্টোকস|প্রান্তিক বেগ|বার্নোলি|আর্কিমিডিস|প্লবতা|surface tension|capillary|viscosity|stokes|terminal velocity|bernoulli|buoyancy/i },
  ],
  phys1_periodic_motion: [
    { code: 'phys1_pendulum_spring', re: /সরল দোলক|সেকেন্ড দোলক|পাহাড়ের উচ্চতা|স্প্রিং|pendulum|spring/i },
  ],
  phys1_waves: [
    { code: 'phys1_sound_doppler', re: /বিট|স্বরকম্প|ডপলার|তীব্রতা লেভেল|ডেসিবেল|শব্দের বেগ|সুরশলাকা|beat|doppler|decibel|intensity|tuning fork|sound/i },
  ],
  phys1_ideal_gas: [
    { code: 'phys1_humidity_dew', re: /শিশিরাঙ্ক|আপেক্ষিক আর্দ্রতা|সম্পৃক্ত বাষ্প|হাইগ্রোমিটার|গ্লেইসার|dew point|humidity|saturated vapor|hygrometer/i },
  ],
  // Physics P2
  phys2_thermodynamics: [
    { code: 'phys2_carnot_entropy', re: /কার্নো|এনট্রপি|তাপ ইঞ্জিন|কর্মদক্ষতা|রেফ্রিজারেটর|কার্যসম্পাদন সহগ|carnot|entropy|heat engine|efficiency|refrigerator/i },
  ],
  phys2_electricity_magnetism: [
    { code: 'phys2_capacitors_gauss', re: /ধারক|ধারকত্ব|ফ্যারাড|ডাইইলেকট্রিক|পরাভৈদ্যুতিক|গাউসের সূত্র|তড়িৎ ফ্লাক্স|capacitor|capacitance|farad|dielectric|gauss|electric flux/i },
  ],
  phys2_current_electricity: [
    { code: 'phys2_kirchhoff_bridges', re: /কার্শফ|হুইটস্টোন|মিটার ব্রিজ|পটেনশিওমিটার|শান্ট|অ্যামিটার|ভোল্টমিটার|গ্যালভানোমিটার|kirchhoff|wheatstone|meter bridge|potentiometer|shunt|ammeter|voltmeter|galvanometer/i },
  ],
  phys2_magnetism: [
    { code: 'phys2_earth_magnetism', re: /ভূ-চুম্বক|বিনতি|বিচ্যুতি|প্যারাচৌম্বক|ডায়াচৌম্বক|ফেরোচৌম্বক|হিস্টেরেসিস|কুরি তাপমাত্রা|earth.*magnet|dip angle|declination|ferromagnetic|paramagnetic|diamagnetic|hysteresis|curie/i },
  ],
  phys2_em_induction: [
    { code: 'phys2_ac_transformers', re: /পরিবর্তী প্রবাহ|ট্রান্সফরমার|ডায়নামো|জেনারেটর|rms|শীর্ষ মান|আকৃতি গুণাঙ্ক|alternating current|transformer|dynamo|generator|peak value/i },
  ],
  phys2_optics: [
    { code: 'phys2_lenses_prisms', re: /লেন্স|প্রিজম|অণুবীক্ষণ|দূরবীক্ষণ|ডায়াপ্টার|মায়োপিয়া|হাইপারমেট্রোপিয়া|lens|prism|microscope|telescope|diopter|myopia/i },
  ],
  phys2_physical_optics: [
    { code: 'phys2_diffraction_polar', re: /অপবর্তন|গ্রেটিং|সমবর্তন|ব্রুস্টার|পোলারয়েড|diffraction|grating|polarization|brewster|polaroid/i },
  ],
  phys2_modern_semiconductors: [
    { code: 'phys2_photoelectric_compton', re: /ফটোতড়িৎ|আলোক-তড়িৎ|কার্য অপেক্ষক|সূচন কম্পাঙ্ক|কম্পটন|ডি-ব্রগলি|হাইজেনবার্গ|এক্স-রে|photoelectric|work function|threshold|compton|de broglie|heisenberg|x-?ray/i },
  ],
  phys2_atomic_nuclear: [
    { code: 'phys2_radioactivity_nuclear', re: /তেজস্ক্রিয়|অর্ধায়ু|গড় আয়ু|ক্ষয় ধ্রুবক|ভর ত্রুটি|বন্ধন শক্তি|ফিশন|ফিউশন|আলফা|বিটা|গামা|radioactiv|half-?life|decay|mass defect|binding energy|fission|fusion/i },
  ],
  phys2_semiconductors: [
    { code: 'phys2_transistors_logic', re: /ট্রানজিস্টর|বিবর্ধক|লজিক গেট|বুলিয়ান|NAND|NOR|XOR|transistor|amplifier|logic gate|boolean/i },
  ],
  // Chemistry
  chem1_periodic_bonding: [
    { code: 'chem1_hybridization_vsepr', re: /সংকরায়ন|হাইব্রিডাইজেশন|VSEPR|হাইড্রোজেন বন্ধন|সমযোজী|আয়নিক বন্ধন|সন্নিবেশ|ভ্যান্ডারওয়ালস|সিগমা|পাই বন্ধন|ফাজান|hybridization|sp3|sp2|hydrogen bond|covalent|coordinate|van der waals|fajan/i },
  ],
  chem1_chemical_changes: [
    { code: 'chem1_thermochemistry', re: /তাপরসায়ন|হেসের সূত্র|এনথালপি|প্রশমন তাপ|দহন তাপ|গঠন তাপ|বন্ধন শক্তি|enthalpy|hess|thermochem|heat of/i },
    { code: 'chem1_ph_buffers', re: /pH|pOH|বাফার|অসওয়াল্ড|লঘুকরণ|pKa|pKb|buffer|ostwald|acid dissociation/i },
  ],
  chem2_environmental: [
    { code: 'chem2_acid_base_water', re: /BOD|COD|DO|TDS|আর্সেনিক|খরতা|ব্রনস্টেড|লুইস এসিড|অনুবন্ধী|এসিড বৃষ্টি|ওজোন|গ্রিনহাউস|water|hardness|bronsted|lewis acid|conjugate|acid rain|ozone|greenhouse/i },
  ],
  chem2_organic: [
    { code: 'chem2_aromatic_benzene', re: /বেনজিন|অ্যারোমেটিক|হাকেল|ফ্রিডেল-ক্রাফট|টলুইন|নাইট্রেশন|সালফোনেশন|benzene|aromatic|huckel|friedel-?crafts|toluene|nitration/i },
  ],
  chem2_quantitative_electrochem: [
    { code: 'chem2_redox_beer', re: /জারণ সংখ্যা|জারণ-বিজারণ|আয়োডোমিতি|আয়োডিমিতি|বিয়ার-ল্যাম্বার্ট|oxidation number|redox|iodometr|beer-?lambert/i },
  ],
  chem2_electrochemistry: [
    { code: 'chem2_nernst_cells', re: /নার্নস্ট|তড়িৎদ্বার বিভব|গ্যালভানিক|ড্যানিয়েল|লবণ সেতু|ফুয়েল সেল|লিথিয়াম|লেড স্টোরেজ|nernst|electrode potential|galvanic|daniell|salt bridge|fuel cell|lithium|lead storage/i },
  ],
  // Higher Math
  hm1_matrices_determinants: [
    { code: 'hm1_determinants_cramer', re: /নির্ণায়ক|অনুরাশি|সহগুণক|ক্রেমার|determinant|minor|cofactor|cramer/i },
  ],
  hm1_vectors: [
    { code: 'hm1_vectors_products', re: /ডট|ক্রস|লম্ব|ক্ষেত্রফল|dot|cross|\\cdot|\\times/i },
  ],
  hm1_straight_lines_circles: [
    { code: 'hm1_line_equations', re: /সরলরেখা|ঢাল|লম্ব রেখা|সমান্তরাল রেখা|অন্তর্ভুক্ত কোণ|ছেদবিন্দু|straight line|slope|perpendicular|parallel|intersect/i },
  ],
  hm1_circles: [
    { code: 'hm1_circle_tangents', re: /স্পর্শক|অভিলম্ব|জ্যা|সাধারণ জ্যা|tangent|normal|chord/i },
  ],
  hm1_permutations_trigonometry: [
    { code: 'hm1_combinations', re: /সমাবেশ|নির্বাচন|কমিটি|combination|select|committee|nCr|\^nC_r/i },
  ],
  hm1_associated_angles: [
    { code: 'hm1_multiple_angles', re: /2A|3A|A\/2|সাইন সূত্র|কোসাইন সূত্র|ত্রিভুজ|multiple|submultiple|sine rule|cosine rule|triangle/i },
  ],
  hm1_calculus: [
    { code: 'hm1_derivatives_maxima', re: /অন্তরীকরণ|অন্তরক|গুরুমান|লঘুমান|চরমমান|স্পর্শকের ঢাল|dy\/dx|\\frac\{d\}\{dx\}|derivative|maxima|minima/i },
  ],
  hm1_integration: [
    { code: 'hm1_definite_area', re: /নির্দিষ্ট যোগজ|ক্ষেত্রফল|\\int_\{?0|\\int_\{?-|\\int_\{?\\pi|definite|area/i },
  ],
  hm2_complex_numbers: [
    { code: 'hm2_roots_unity', re: /এককের ঘনমূল|ডি-ময়ভার|\\omega|omega|cube root of unity|de moivre/i },
  ],
  hm2_conics_inverse_trig: [
    { code: 'hm2_ellipse_hyperbola', re: /উপবৃত্ত|অধিবৃত্ত|অসীমতট|ellipse|hyperbola|asymptote/i },
  ],
  // Biology
  bio1_cell_microorganisms: [
    { code: 'bio1_dna_rna_protein', re: /DNA|RNA|রেপ্লিকেশন|ট্রান্সক্রিপশন|ট্রান্সলেশন|কোডন|নিউক্লিওটাইড|জিন|replication|transcription|translation|codon|nucleotide/i },
  ],
  bio1_microorganisms: [
    { code: 'bio1_malaria_diseases', re: /ম্যালেরিয়া|প্লাজমোডিয়াম|ডেঙ্গু|হেপাটাইটিস|কলেরা|টাইফয়েড|malaria|plasmodium|dengue|hepatitis|cholera/i },
  ],
  bio1_physiology_biotech: [
    { code: 'bio1_respiration_transpiration', re: /শ্বসন|গ্লাইকোলাইসিস|ক্রেবস|প্রস্বেদন|খনিজ লবণ|অভিস্রবণ|ব্যাপন|respiration|glycolysis|krebs|transpiration|mineral|osmosis/i },
  ],
  bio2_animal_intro: [
    { code: 'bio2_grasshopper_rohu', re: /ঘাসফড়িং|ওমাটিডিয়াম|মালপিজিয়ান|রুই মাছ|পটকা|ফুলকা|ভেনাস হার্ট|grasshopper|ommatidium|malpighian|rohu|labeo|swim bladder/i },
  ],
  bio2_blood_circulation: [
    { code: 'bio2_heart_cardiac', re: /হৃৎপিণ্ড|কার্ডিয়াক|পেসমেকার|SA নোড|AV নোড|ধমনী|শিরা|রক্তচাপ|ইসিজি|এনজিনা|heart|cardiac|pacemaker|artery|vein|blood pressure|ecg|angina/i },
  ],
  bio2_coordination: [
    { code: 'bio2_endocrine_hormones', re: /হরমোন|অন্তঃক্ষরা|পিটুইটারি|থাইরয়েড|অ্যাড্রেনাল|ইনসুলিন|গ্লুকাগন|প্যারাথাইরয়েড|hormone|endocrine|pituitary|thyroid|adrenal|insulin|glucagon/i },
  ],
  bio2_genetics_evolution: [
    { code: 'bio2_evolution', re: /বিবর্তন|ডারউইন|ল্যামার্ক|প্রাকৃতিক নির্বাচন|জীবাশ্ম|সমসংস্থ|সমবৃত্তীয়|evolution|darwin|lamarck|natural selection|fossil|homologous/i },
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
  for (const r of topics) {
    topicByChapterAndCode.set(`${r.chapter_code}:${r.topic_code}`, r.topic_id);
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
    let target = q.topic_id;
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

  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY-RUN'} | Moving ${updates.length} / ${questions.length} questions into granular sub-topics`);
  for (const r of topics) {
    console.log(`${r.chapter_name.slice(0, 38).padEnd(38)} | ${r.topic_name.slice(0, 42).padEnd(42)} | ${counts.get(r.topic_id) || 0}`);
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
    console.log(`Committed ${updates.length} intra-chapter sub-topic updates.`);
  }

  await client.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
