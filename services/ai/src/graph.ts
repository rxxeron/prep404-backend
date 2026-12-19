// Syllabus Knowledge Graph & Graph RAG query expansion for Prep404 Mistake Vault and AI Tutor.
// Graph schema: subject -> chapter -> topic -> prerequisite -> topic

export interface SyllabusTopicNode {
  id: string;
  subject: string;
  chapter: string;
  topic: string;
  prerequisites: string[];
}

export const SYLLABUS_TOPICS: SyllabusTopicNode[] = [
  { id: 'vector_resolution', subject: 'Physics', chapter: 'Vector', topic: 'Vector Resolution', prerequisites: [] },
  { id: 'projectile_motion', subject: 'Physics', chapter: 'Kinematics', topic: 'Projectile Motion', prerequisites: ['vector_resolution'] },
  { id: 'newtons_laws', subject: 'Physics', chapter: 'Newtonian Mechanics', topic: "Newton's Laws & Friction", prerequisites: ['vector_resolution', 'projectile_motion'] },
  { id: 'circular_motion', subject: 'Physics', chapter: 'Newtonian Mechanics', topic: 'Circular Motion & Banking', prerequisites: ['newtons_laws'] },
  { id: 'work_energy', subject: 'Physics', chapter: 'Work Energy Power', topic: 'Work-Energy Theorem', prerequisites: ['newtons_laws'] },
  { id: 'gravitation', subject: 'Physics', chapter: 'Gravitation', topic: 'Orbital Velocity & Escape Velocity', prerequisites: ['circular_motion', 'work_energy'] },
  { id: 'electrostatics', subject: 'Physics', chapter: 'Electrostatics', topic: "Coulomb's Law & Electric Field", prerequisites: ['vector_resolution'] },
  { id: 'current_electricity', subject: 'Physics', chapter: 'Current Electricity', topic: "Kirchhoff's Laws & Circuits", prerequisites: ['electrostatics'] },
  { id: 'electromagnetism', subject: 'Physics', chapter: 'Electromagnetism', topic: 'Lorentz Force & Induction', prerequisites: ['vector_resolution', 'current_electricity'] },
  { id: 'thermodynamics', subject: 'Physics', chapter: 'Thermodynamics', topic: 'Laws of Thermodynamics', prerequisites: ['work_energy'] },
  { id: 'atomic_structure', subject: 'Chemistry', chapter: 'Atomic Structure', topic: 'Electronic Configuration & Orbitals', prerequisites: [] },
  { id: 'hybridization', subject: 'Chemistry', chapter: 'Periodic Properties', topic: 'Hybridization & VSEPR', prerequisites: ['atomic_structure'] },
  { id: 'chemical_bonding', subject: 'Chemistry', chapter: 'Chemical Bonding', topic: 'Polarity & Intermolecular Forces', prerequisites: ['hybridization'] },
  { id: 'hydrocarbons', subject: 'Chemistry', chapter: 'Organic Chemistry', topic: 'Hydrocarbons & Isomerism', prerequisites: ['hybridization'] },
  { id: 'benzene_substitution', subject: 'Chemistry', chapter: 'Organic Chemistry', topic: 'Benzene Electrophilic Substitution', prerequisites: ['hydrocarbons', 'chemical_bonding'] },
  { id: 'carbonyls', subject: 'Chemistry', chapter: 'Organic Chemistry', topic: 'Aldehydes Ketones & Carboxylic Acids', prerequisites: ['hydrocarbons', 'chemical_bonding'] },
  { id: 'equilibrium', subject: 'Chemistry', chapter: 'Chemical Equilibrium', topic: 'pH Buffer & Solubility Product', prerequisites: ['chemical_bonding'] },
  { id: 'electrochemistry', subject: 'Chemistry', chapter: 'Electrochemistry', topic: 'Nernst Equation & Electrolysis', prerequisites: ['atomic_structure', 'equilibrium'] },
  { id: 'matrices', subject: 'Math', chapter: 'Matrices & Determinants', topic: 'Matrix Inversion & Systems', prerequisites: [] },
  { id: 'straight_lines', subject: 'Math', chapter: 'Straight Lines', topic: 'Slope & Locus', prerequisites: [] },
  { id: 'conics', subject: 'Math', chapter: 'Circles & Conics', topic: 'Parabola Ellipse Hyperbola', prerequisites: ['straight_lines'] },
  { id: 'trigonometry', subject: 'Math', chapter: 'Trigonometry', topic: 'Trigonometric Identities', prerequisites: [] },
  { id: 'differentiation', subject: 'Math', chapter: 'Differentiation', topic: 'Limits & Derivatives', prerequisites: ['straight_lines', 'trigonometry'] },
  { id: 'integration', subject: 'Math', chapter: 'Integration', topic: 'Definite & Indefinite Integrals', prerequisites: ['differentiation'] },
  { id: 'complex_numbers', subject: 'Math', chapter: 'Complex Numbers', topic: "De Moivre's Theorem", prerequisites: ['trigonometry'] },
  { id: 'cell_biology', subject: 'Biology', chapter: 'Cell Biology', topic: 'Cell Organelles & Mitosis', prerequisites: [] },
  { id: 'genetics', subject: 'Biology', chapter: 'Genetics', topic: 'Mendelian Inheritance & DNA Replication', prerequisites: ['cell_biology'] },
  { id: 'blood_circulation', subject: 'Biology', chapter: 'Human Physiology', topic: 'Blood & Circulation', prerequisites: ['cell_biology'] },
  { id: 'respiration', subject: 'Biology', chapter: 'Human Physiology', topic: 'Respiration & Gas Exchange', prerequisites: ['blood_circulation'] },
  { id: 'photosynthesis', subject: 'Biology', chapter: 'Botany', topic: 'Photosynthesis & Cellular Respiration', prerequisites: ['cell_biology'] },
];

const BY_ID = new Map(SYLLABUS_TOPICS.map((t) => [t.id, t]));

function matchTopics(query: string, subject = ''): SyllabusTopicNode[] {
  const low = query.toLowerCase();
  const subjLow = subject.trim().toLowerCase();
  const tokens = new Set((low.match(/[a-z0-9\u0980-\u09FF]{3,}/g) ?? []));
  const scored: Array<{ score: number; node: SyllabusTopicNode }> = [];
  for (const node of SYLLABUS_TOPICS) {
    if (subjLow && node.subject.toLowerCase() !== subjLow) continue;
    const hay = `${node.chapter} ${node.topic}`.toLowerCase();
    let score = hay.includes(low) && low.length >= 4 ? 5 : 0;
    const labelTokens = hay.match(/[a-z0-9\u0980-\u09FF]{3,}/g) ?? [];
    for (const tok of labelTokens) {
      if (tokens.has(tok)) score += 2;
    }
    if (score > 0) scored.push({ score, node });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 4).map((s) => s.node);
}

export function expandGraphQuery(query: string, subject = '', maxHops = 2) {
  const seeds = matchTopics(query, subject);
  const seen = new Set(seeds.map((s) => s.id));
  const prereqs: SyllabusTopicNode[] = [];
  const neighbours: SyllabusTopicNode[] = [];

  const queue: Array<{ node: SyllabusTopicNode; depth: number }> = seeds.map((node) => ({ node, depth: 0 }));
  while (queue.length) {
    const { node, depth } = queue.shift()!;
    if (depth >= maxHops) continue;
    for (const pid of node.prerequisites) {
      if (seen.has(pid)) continue;
      const p = BY_ID.get(pid);
      if (!p) continue;
      seen.add(pid);
      prereqs.push(p);
      queue.push({ node: p, depth: depth + 1 });
    }
  }

  for (const s of seeds) {
    for (const cand of SYLLABUS_TOPICS) {
      if (cand.chapter === s.chapter && !seen.has(cand.id)) {
        seen.add(cand.id);
        neighbours.push(cand);
      }
    }
  }

  const matchedTopics = seeds.map((s) => s.topic);
  const prerequisiteTopics = prereqs.map((p) => p.topic);
  const neighbourTopics = neighbours.slice(0, 4).map((n) => n.topic);
  const terms = [...matchedTopics, ...prerequisiteTopics, ...neighbourTopics];

  return {
    originalQuery: query,
    expandedQuery: terms.length ? `${query} | related: ${terms.join(', ')}` : query,
    matchedTopics,
    prerequisiteTopics,
    neighbourTopics,
  };
}

export function diagnoseMistakePrerequisites(missedTopics: string[], maxHops = 2) {
  const impact = new Map<string, Set<string>>();
  const minDepth = new Map<string, number>();

  for (const raw of missedTopics) {
    const seeds = matchTopics(raw);
    const visited = new Set(seeds.map((s) => s.id));
    const queue: Array<{ node: SyllabusTopicNode; depth: number }> = seeds.map((node) => ({ node, depth: 0 }));
    while (queue.length) {
      const { node, depth } = queue.shift()!;
      if (depth >= maxHops) continue;
      for (const pid of node.prerequisites) {
        const p = BY_ID.get(pid);
        if (!p) continue;
        if (!impact.has(pid)) impact.set(pid, new Set());
        impact.get(pid)!.add(raw);
        if (!minDepth.has(pid) || depth + 1 < minDepth.get(pid)!) minDepth.set(pid, depth + 1);
        if (!visited.has(pid)) {
          visited.add(pid);
          queue.push({ node: p, depth: depth + 1 });
        }
      }
    }
  }

  return [...impact.entries()]
    .sort((a, b) => b[1].size - a[1].size || (minDepth.get(a[0]) ?? 9) - (minDepth.get(b[0]) ?? 9))
    .map(([pid, missed]) => {
      const node = BY_ID.get(pid)!;
      return {
        topicId: node.id,
        topic: node.topic,
        subject: node.subject,
        chapter: node.chapter,
        hopDistance: minDepth.get(pid) ?? 1,
        unlocksMissedTopics: [...missed].sort(),
      };
    });
}
