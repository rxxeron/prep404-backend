// Words that clearly belong to one topic (matched on the lower-cased question and options), keyed by topic code.
// Topics without a safe sign are left out: they are never suggested.
export const SIGNS: Record<string, RegExp> = {
  // physics
  measurement_units_vectors: /মাত্রা সমীকরণ|মাত্রা কোনটি|এর মাত্রা|dimensional|ভার্নিয়ার|স্ক্রু ?গজ|লঘিষ্ঠ গণন|ডট গুণন|ক্রস গুণন|একক ভেক্টর|unit vector|ভেক্টর রাশি|স্কেলার রাশি/,
  kinematics_dynamics: /প্রাস|projectile|নিক্ষেপ|টর্ক|torque|জড়তার ভ্রামক|moment of inertia|সুষম ত্বরণ|uniform acceleration|কেন্দ্রমুখী|centripetal|ঘর্ষণ গুণাঙ্ক/,
  mechanics: /গতিশক্তি|kinetic energy|বিভব ?শক্তি|মুক্তি ?বেগ|escape velocity|অভিকর্ষজ|মহাকর্ষ|gravitation|ভরবেগ|momentum|ভূস্থির|geostationary|অশ্বক্ষমতা|horse ?power/,
  fluids_and_matter: /সান্দ্রতা|viscosity|পৃষ্ঠ ?টান|surface tension|ইয়ং.{0,6}গুণাঙ্ক|young'?s modulus|পয়সনের অনুপাত|বার্নৌলি|bernoulli|স্পর্শ ?কোণ/,
  waves_shm_gas: /সরল ছন্দিত|simple harmonic|সরল দোলক|pendulum|ডপলার|doppler|বীট|স্থির তরঙ্গ|কম্পাঙ্ক.{0,40}শব্দ|মূল গড় বর্গ|গড় মুক্ত পথ/,
  thermodynamics: /এনট্রপি|entropy|কার্নো|carnot|রুদ্ধতাপীয়|adiabatic|সমোষ্ণ|isothermal|তাপ ইঞ্জিন|heat engine/,
  electrostatics_capacitors: /ধারকত্ব|capacitance|capacitor|কুলম্বের সূত্র|তড়িৎ ফ্লাক্স|তড়িৎ দ্বিমেরু|electric field|সমান্তরাল পাত/,
  electricity: /রোধের|আপেক্ষিক রোধ|resistivity|হুইটস্টোন|wheatstone|kirchhoff|কার্শফ|মিটার ব্রিজ|গ্যালভানোমিটার|চৌম্বক ক্ষেত্র|magnetic field|স্বকীয় আবেশ|ট্রান্সফর্মার|transformer|দিক ?পরিবর্তী/,
  optics: /প্রতিসরাঙ্ক|refractive index|ফোকাস দূরত্ব|focal length|ব্যতিচার|interference|অপবর্তন|diffraction|সমবর্তন|দ্বি-?চিড়|প্রিজম|prism|দূরবীক্ষণ/,
  modern_physics: /ফটো ?তড়িৎ|photoelectric|অর্ধায়ু|half[- ]life|তেজস্ক্রিয়|radioactiv|আলোর বেগের.{0,30}(?:দৈর্ঘ্য|ভর|সময়)|কম্পটন|compton|ডি ব্রগলি|de broglie|কার্য ?অপেক্ষক|work function/,
  semiconductors_electronics: /ট্রানজিস্টর|transistor|ডায়োড|diode|অর্ধপরিবাহী|অর্ধ পরিবাহী|semiconductor|ডোপিং|ডোপেন্ট|লজিক গেট|logic gate|রেকটিফায়ার|rectifier/,
  // chemistry
  atomic_structure: /কোয়ান্টাম সংখ্যা|quantum number|অরবিটাল|orbital|ইলেকট্রন বিন্যাস|electronic configuration|রিডবার্গ|rydberg|বামার|balmer|লাইমেন|আইসোটোন|isotone/,
  periodic_bonding: /সংকরায়ন|সংকরণ|hybridi[sz]ation|আয়নীকরণ শক্তি|ionization (?:energy|potential)|তড়িৎ ঋণাত্মকতা|electronegativity|হাইড্রোজেন বন্ধন|hydrogen bond|বন্ধন কোণ|bond angle|পর্যায় সারণি|periodic table|সন্নিবেশ/,
  qualitative_analysis: /দ্রাব্যতা গুণফল|solubility product|শিখা পরীক্ষা|flame test|আয়ন শনাক্ত|শনাক্তকরণে|নেসলার|ক্রোমাটোগ্রাফি|chromatograph|ধৌতকরণ/,
  chemical_equilibrium: /লা-?শাতে|le chatelier|সাম্য ?ধ্রুবক|সাম্যাবস্থা|equilibrium constant|বাফার|buffer|\bph\b(?!\}?_|₃)|সক্রিয়ন শক্তি|activation energy|বিক্রিয়ার হার|rate of (?:the )?reaction|বিক্রিয়ার ক্রম|বিক্রিয়া তাপ|প্রশমন তাপ|enthalpy|প্রভাবক/,
  environmental_chemistry: /গ্রিন ?হাউ[জস]|greenhouse|ওজোন|ozone|এসিড বৃষ্টি|acid rain|\bbod\b|\bcod\b|পানির খরতা|অনুবন্ধী (?:অম্ল|ক্ষার)|conjugate (?:acid|base)|বয়েলের সূত্র|boyle'?s law|চার্লস/,
  organic_hydrocarbons: /iupac|অ্যালকেন|অ্যালকিন|অ্যালকাইন|\balkanes?\b|\balkenes?\b|\balkynes?\b|সমাণু|isomer|বেনজিন|benzene|মারকনিকভ|markovnikov|ওজোনোলাইসিস/,
  organic_chemistry: /অ্যালকোহল|\balcohols?\b|অ্যালডিহাইড|aldehyde|কিটোন|ketone|অ্যামিন|\bamines?\b|এস্টার|\besters?\b|ফেনল|phenol|গ্রিগনার্ড|grignard|লুকাস|lucas|টলেন|tollen|ফেহলিং|fehling|পলিমার|polymer/,
  quantitative_stoichiometry: /মোলারিটি|molarity|মোলালিটি|molality|নরমালিটি|টাইট্রেশন|titration|অ্যাভোগেড্রো|avogadro|ppm|শতকরা সংযুতি|বিয়ার-?ল্যাম্বার্ট/,
  redox_electrochem: /জারণ সংখ্যা|জারণ মান|oxidation (?:number|state)|জারক|বিজারক|তড়িৎ ?বিশ্লেষ|electrolysis|ফ্যারাডে|faraday|অ্যানোড|anode|ক্যাথোড|cathode|নার্নস্ট|nernst|তড়িৎদ্বার বিভব/,
  // biology
  cell_biology: /মাইটোসিস|mitosis|মিয়োসিস|মায়োসিস|মিয়োসিস|meiosis|মাইটোকন্ড্রিয়া|mitochondri|রাইবোসোম|ribosome|গলগি|golgi|প্লাস্টিড|লাইসো[জস]োম|কোষ ?প্রাচীর|cell wall|এন্ডোপ্লাজমিক|নিউক্লিওটাইড/,
  microorganisms: /ভাইরাস|\bvirus|ব্যাকটেরিয়া|bacteria|ম্যালেরিয়া|malaria|plasmodium|ব্যাকটেরিওফায/,
  plant_taxonomy_tissue: /শৈবাল|\balgae?\b|ছত্রাক|\bfung(?:i|us)\b|ব্রায়োফাইট|bryophyt|টেরিডোফাইট|pteridophyt|নগ্নবীজী|gymnosperm|ভাজক টিস্যু|জাইলেম|xylem|ফ্লোয়েম|phloem|একবীজপত্রী/,
  botany: /সালোকসংশ্লেষণ|photosynthesis|প্রস্বেদন|transpiration|ক্যালভিন চক্র|calvin cycle|টিস্যু কালচার|tissue culture|পরাগায়ন|pollination|দ্বিনিষেক|রিকম্বিনেন্ট|recombinant|পত্ররন্ধ্র/,
  animal_diversity: /পর্বের|phylum|হাইড্রা|\bhydra\b|ঘাসফড়িং|grasshopper|রুই মাছ|কর্ডাটা|chordata|আর্থ্রোপোডা|arthropod|মোলাস্কা|mollusc|সিলেন্টেরন|নিডারিয়া/,
  digestion_circulation_respiration: /হৃৎপিণ্ড|হৃদপিণ্ড|\bheart\b|রক্তচাপ|blood pressure|লোহিত (?:রক্ত)?কণিকা|শ্বেত (?:রক্ত)?কণিকা|অণুচক্রিকা|platelet|পাকস্থলী|stomach|পাচক রস|পিত্তরস|ফুসফুস|\blungs?\b|অ্যালভিওল|alveol/,
  human_physiology: /নেফ্রন|nephron|বৃক্ক|kidney|হরমোন|hormone|নিউরন|neuron|করোটি|মস্তিষ্ক|\bbrain\b|অস্থি|অ্যান্টিবডি|antibod|প্রতিবর্ত|reflex|রেটিনা|\bretina\b|ঋতুস্রাব|পেশি/,
  genetics: /মেন্ডেল|mendel|বর্ণান্ধ|colou?r[- ]blind|হিমোফিলিয়া|h[a]?emophilia|ফিনোটাইপ|phenotyp|জিনোটাইপ|genotyp|এপিস্ট্যাসিস|epistasis|ডারউইন|darwin|ল্যামার্ক|lamarck|বিবর্তন/,
  // mathematics
  linear_algebra: /ম্যাট্রিক্স|নির্ণায়ক|matrix|matrices|determinant|bmatrix|vmatrix/,
  conics: /পরাবৃত্ত|উপবৃত্ত|অধিবৃত্ত|parabola|ellipse|hyperbola|উৎকেন্দ্রিকতা|eccentricity|উপকেন্দ্র/,
  circles_2d: /বৃত্তের সমীকরণ|equation of the circle|বৃত্তের কেন্দ্র|বৃত্তটির|সাধারণ জ্যা/,
  coordinate_geometry: /সরলরেখার|সরলরেখাদ্বয়|রেখাটির ঢাল|straight line|পোলার স্থানাঙ্ক|সঞ্চারপথ|মূলবিন্দু থেকে.{0,40}দূরত্ব/,
  limits_differentiation: /\\lim|\\frac\{dy\}|\\frac\{d\}|অন্তরজ|অন্তরক|derivative|গুরুমান|লঘুমান/,
  calculus: /\\int|যোগজ|integral|integrate/,
  complex_numbers: /জটিল সংখ্যা|complex number|আর্গুমেন্ট|\\omega\^|কাল্পনিক একক|এককের ঘনমূল/,
  polynomials_complex: /সমীকরণের মূল|সমীকরণটির মূল|মূলদ্বয়|roots of the equation|দ্বিপদী|binomial|বিস্তৃতিতে|expansion of/,
  permutations_combinations: /কত প্রকারে|কতভাবে|how many ways|বিন্যাস সংখ্যা|সমাবেশ সংখ্যা/,
  inverse_trigonometry: /(?:sin|cos|tan|cot|sec)\s*\^\{?-1|arcsin|arctan|arccos/,
  hm_probability: /সম্ভাবনা|probability|ভেদাঙ্ক|variance|পরিমিত ব্যবধান|standard deviation/,
  statics_dynamics: /বলদ্বয়ের লব্ধি|লামির|lami'?s theorem|ভারকেন্দ্র|সমান্তরাল বল/,
  arithmetic: /শতকরা|percent|সুদ|\binterest\b|\bprofit|গড় বয়স/,
  geometry: /ত্রিভুজের কোণ|বহুভুজ|polygon|চতুর্ভুজ|quadrilateral|বিপ্রতীপ|সমবাহু ত্রিভুজ|parallel lines/,
  // english
  prepositions: /appropriate preposition|correct preposition|suitable preposition/,
  vocabulary_idioms: /synonym|antonym|closest in meaning|opposite in meaning|opposite of the word|সমার্থক শব্দ.{0,60}[a-z]{4}|meaning of the word/,
  idioms_phrases_proverbs: /\bidiom|\bproverb|the phrase ['"‘“]|means? ['"‘“]?to\b.{0,40}phrase/,
  voice_narration_clauses: /passive (?:voice|form)|active voice|indirect (?:speech|narration)|direct speech|complex sentence|compound sentence|subordinate clause|make it passive/,
  noun_pronoun_determiner: /\bplural\b|singular (?:number|form)|\bpronoun\b|abstract noun|collective noun|feminine|definite article/,
  adjective_adverb_degree: /superlative|comparative degree|positive degree|\badverb\b|\badjective\b/,
  tense_modals_conditionals: /if i were|if i had|\bpast perfect\b|\bpresent perfect\b|conditional sentence|modal (?:verb|auxiliary)/,
  group_verbs_spelling: /correctly spel|correct spelling|spelt correctly|misspel|one[- ]word substitution|phrasal verb|group verb/,
  translation_analogy: /translat|অনুবাদ|analogy|analogous/,
  reading_comprehension: /according to the (?:passage|author|text)|the passage|main idea|the author (?:implies|suggests|mentions)/,
  error_detection_correction: /which (?:sentence|one|of the following(?: sentences)?) is (?:in)?correct|correct sentence|incorrect sentence|identify the error|শুদ্ধ বাক্য/,
  // bangla
  bangla_byakoron: /সমাস|সন্ধি|কারক|উপসর্গ|প্রত্যয়|ধ্বনি|বিভক্তি|তৎসম|তদ্ভব|ধাতু|ক্রিয়াপদ/,
  bangla_bagdhara_shuddhi: /বাগধারা|শুদ্ধ বানান|বানানটি|সমার্থক শব্দ|বিপরীতার্থক|বিপরীত শব্দ|এক কথায়|প্রবাদ|পারিভাষিক/,
  bangla_prose_poetry: /কবিতা|উপন্যাস|গল্পে|নাটক|কাব্যগ্রন্থ|রবীন্দ্রনাথ|নজরুল|জীবনানন্দ|বঙ্কিমচন্দ্র|শরৎচন্দ্র|লালসালু|ছদ্মনাম|রচয়িতা/,
  // general knowledge
  bangladesh_affairs: /মুক্তিযুদ্ধ|liberation war|বঙ্গবন্ধু|বাংলাদেশের|bangladesh|সংবিধানের|বীরশ্রেষ্ঠ|সেক্টর|মুজিবনগর/,
  international_affairs: /জাতিসংঘ|united nations|ইউনেস্কো|unesco|সার্ক|\bsaarc\b|\bnato\b|ন্যাটো|রাজধানী|\bcapital of\b|মুদ্রার নাম|সদর দপ্তর|headquarter|নোবেল|nobel|বিশ্বযুদ্ধ|world war|অলিম্পিক/,
  // ict and reasoning
  ict_number_logic: /হেক্সাডেসিমেল|hexadecimal|বাইনারি|\bbinary\b|অক্টাল|বুলিয়ান|boolean/,
  ict_web_c_db: /\bhtml\b|\bsql\b|#include|printf|ডেটাবেজ|\bdatabase\b/,
  ict_networking: /টপোলজি|topology|বায়োমেট্রিক|biometric|\bwi-?fi\b|ব্লুটুথ|bluetooth|ক্লাউড কম্পিউটিং|ব্যান্ডউইথ|bandwidth/,
  critical_reasoning: /strengthen|weaken|the argument|assumption/,
  analytical_puzzles: /seating|blood relation|data sufficiency|সারিতে বসে/,
};
// Where the import put every question of a subject that it could not place.
export const DEFAULTS = new Set(['human_physiology', 'chemical_equilibrium', 'mechanics', 'polynomials_complex', 'algebra', 'bangla_byakoron',
  'international_affairs', 'ict_networking', 'critical_reasoning', 'grammar_and_usage']);
// Too broad to suggest without a clear sign in the question.
export const BROAD = new Set(['arithmetic', 'reading_comprehension', 'bangla_prose_poetry', 'chemical_equilibrium', 'mechanics']);
// Topics that overlap: a question in one of a group is not "wrong" when the other fits too.
export const NEAR: string[][] = [
  ['kinematics_dynamics', 'mechanics', 'measurement_units_vectors', 'statics_dynamics'], ['electrostatics_capacitors', 'electricity'],
  ['waves_shm_gas', 'thermodynamics'], ['modern_physics', 'optics', 'mechanics'], ['organic_hydrocarbons', 'organic_chemistry'],
  ['atomic_structure', 'periodic_bonding'], ['quantitative_stoichiometry', 'chemical_equilibrium'], ['qualitative_analysis', 'environmental_chemistry'],
  ['cell_biology', 'genetics'], ['microorganisms', 'plant_taxonomy_tissue'], ['plant_taxonomy_tissue', 'botany'], ['digestion_circulation_respiration', 'human_physiology'],
  ['circles_2d', 'coordinate_geometry', 'geometry', 'conics', 'mensuration_coordinate'], ['limits_differentiation', 'calculus'], ['linear_algebra', 'vectors'],
  ['trigonometry', 'hm_trigonometry', 'inverse_trigonometry'], ['polynomials_complex', 'algebra', 'complex_numbers'], ['hm_probability', 'sets_and_probability', 'permutations_combinations'],
  ['geometry', 'trigonometry'], ['arithmetic', 'algebra'], ['measurement_units_vectors', 'vectors'],
  ['grammar_and_usage', 'cloze_test', 'error_detection_correction', 'tense_modals_conditionals', 'voice_narration_clauses', 'prepositions',
    'noun_pronoun_determiner', 'adjective_adverb_degree', 'conjunctions_connectors'],
  ['vocabulary_idioms', 'idioms_phrases_proverbs', 'group_verbs_spelling', 'translation_analogy', 'cloze_test'], ['bangla_byakoron', 'bangla_bagdhara_shuddhi'],
  ['reading_comprehension', 'cloze_test', 'vocabulary_idioms'], ['bangladesh_affairs', 'international_affairs'],
];
