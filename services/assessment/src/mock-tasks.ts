// Tasks for the parts of an admission test that are done by hand. Written for Prep404: they are the kind of thing such tests ask, not
// questions of any university.
const ESSAYS = ['Should students be allowed to use phones in class?', 'Is online learning as good as learning in a classroom?', 'What makes a good leader?', 'Should voluntary work be part of every degree?', 'How has social media changed friendship?',
  'Is it better to live in a city or in a village?', 'What can young people do about traffic in Dhaka?', 'Should university education be free?', 'Does money bring happiness?', 'How can Bangladesh prepare for a changing climate?',
  'Is failure necessary for success?', 'Should every student learn to program?', 'What is the most important invention of the last hundred years?', 'Do examinations show what a student really knows?', 'Should plastic bags be banned completely?',
  'How should tourism in Cox’s Bazar grow?', 'Is it right to keep animals in zoos?', 'What does it mean to be educated?', 'Will artificial intelligence create more jobs than it takes away?', 'Why do you want to study the subject you have chosen?'];
const STORIES = ['Begin with: “The last bus had already left when I noticed the bag.”', 'A stranger returns something you lost ten years ago.', 'The day the lights went out in the whole city.', 'Two friends find a letter that was never posted.',
  'End with: “And that is why I never go back to that shop.”', 'A boat trip that does not go as planned.', 'Your grandmother’s old radio starts to speak to you.', 'One morning nobody in your street remembers your name.'];
const PARAGRAPHS = ['A rainy day in your town', 'A book that changed your mind', 'The person you admire most', 'Your favourite festival', 'A journey by train', 'The first day at a new school', 'A skill you want to learn', 'The view from your window'];
const DRAWINGS = ['Draw the corner of a room with a table, a chair and an open window. Show where the light comes from.', 'Draw a rickshaw stand in the rain, seen from the first floor.', 'Draw a cube, a cylinder and a ball on a table, with their shadows.',
  'Draw a tea stall in the evening with three people.', 'Design a small bus stop for your street: one view from the front, one from above.', 'Draw your own hand holding a pencil.', 'Draw a staircase seen from below.', 'Compose a picture from five triangles and two circles that shows movement.'];

export function taskFor(s: { name: string; kind: string; questions?: number; words?: number }, random = Math.random): string {
  const some = (list: string[], n: number) => { const left = [...list]; return Array.from({ length: Math.min(n, left.length) }, () => left.splice(Math.floor(random() * left.length), 1)[0]!); };
  const words = s.words ? ` Use about ${s.words} words.` : '';
  if (s.kind === 'drawing') return some(DRAWINGS, s.questions ?? 2).map((d, i, all) => (all.length > 1 ? `${i + 1}. ${d}` : d)).join('\n');
  if (/story/i.test(s.name)) return `Write a short story. ${some(STORIES, 1)[0]}${words}`;
  if (/paragraph|passage/i.test(s.name)) return `Write a paragraph: ${some(PARAGRAPHS, 1)[0]}.${words}`;
  if (/reading/i.test(s.name)) return `Read a short article in an English newspaper and write down its main points in your own words. Then write a paragraph: ${some(PARAGRAPHS, 1)[0]}.${words}`;
  return `Write an essay: ${some(ESSAYS, 1)[0]}${words}`;
}
