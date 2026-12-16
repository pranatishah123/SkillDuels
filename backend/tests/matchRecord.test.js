import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app from '../src/app.js';
import { ENV } from '../src/config/env.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Match } from '../src/models/Match.js';
import { Question } from '../src/models/Question.js';
import { User } from '../src/models/User.js';

let mongoServer;

before(async () => {
  process.env.NODE_ENV = 'test';
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 120000 } });
  await connectDB(mongoServer.getUri());
});

after(async () => {
  await disconnectDB();
  if (mongoServer) await mongoServer.stop();
});

async function makeUser(name) {
  const user = await User.create({ name, email: `${name.toLowerCase().replaceAll(' ', '.')}@test.dev`, password: 'Password123' });
  return { user, token: jwt.sign({ id: user.id, role: user.role }, ENV.JWT_SECRET) };
}

async function makeMatch(players, mode = 'live', matchId = `test_${Math.random().toString(36).slice(2)}`) {
  return Match.create({
    matchId,
    categoryId: 'test-category',
    mode,
    status: 'in_progress',
    players: players.map(({ userId, name }) => ({ userId, name, score: 0 })),
    questions: [0, 1, 2].map((q) => ({
      id: `question-${q}`, text: `Question ${q} with enough text`,
      options: ['Correct', 'Wrong 1', 'Wrong 2', 'Wrong 3'], answer: 0, difficulty: 'easy',
    })),
  });
}

function submit(token, matchId, answers, extra = {}) {
  return request(app).post('/api/matches/record')
    .set('Authorization', `Bearer ${token}`)
    .send({ matchId, answers, ...extra });
}

test('two participants save independently and server derives score and XP', async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), Question.deleteMany({})]);
  const a = await makeUser('Player Alpha');
  const b = await makeUser('Player Beta');
  const match = await makeMatch([
    { userId: a.user.id, name: a.user.name },
    { userId: b.user.id, name: b.user.name },
  ]);
  const [ra, rb] = await Promise.all([
    submit(a.token, match.matchId, [
      { questionId: 'question-0', choice: 0, time: 0 },
      { questionId: 'question-1', choice: 1, time: 1 },
      { questionId: 'question-2', choice: null, time: null },
    ], { myScore: 99999, correct: 999, xp: 99999 }),
    submit(b.token, match.matchId, [
      { questionId: 'question-0', choice: 1, time: 1 },
      { questionId: 'question-1', choice: 0, time: 15 },
      { questionId: 'question-2', choice: 3, time: 4 },
    ], { myScore: 99999, correct: 999, xp: 99999 }),
  ]);
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200);

  const saved = await Match.findOne({ matchId: match.matchId }).lean();
  assert.deepEqual(saved.players[0].answers.map((answer) => answer.choice), [0, 1, null]);
  assert.deepEqual(saved.players[1].answers.map((answer) => answer.choice), [1, 0, 3]);
  assert.equal(saved.players[0].score, 150);
  assert.equal(saved.players[1].score, 100);
  assert.equal(saved.status, 'completed');
  const [updatedA, updatedB] = await Promise.all([User.findById(a.user.id), User.findById(b.user.id)]);
  assert.equal(updatedA.matches, 1);
  assert.equal(updatedB.matches, 1);
  assert.equal(updatedA.history[0].myScore, 150);
  assert.equal(updatedB.history[0].myScore, 100);
});

test('repeated submission does not award XP or increment stats twice', async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({})]);
  const a = await makeUser('Repeat Player');
  const b = await makeUser('Repeat Rival');
  const match = await makeMatch([
    { userId: a.user.id, name: a.user.name },
    { userId: b.user.id, name: b.user.name },
  ]);
  const aAnswers = [
    { questionId: 'question-0', choice: 0, time: 1 },
    { questionId: 'question-1', choice: 0, time: 2 },
    { questionId: 'question-2', choice: 0, time: 3 },
  ];
  await submit(a.token, match.matchId, aAnswers);
  await submit(b.token, match.matchId, []);
  const before = await User.findById(a.user.id).lean();
  const replay = await submit(a.token, match.matchId, aAnswers, { myScore: 0, correct: 0, xp: 0 });
  const afterReplay = await User.findById(a.user.id).lean();
  assert.equal(replay.status, 200);
  assert.equal(afterReplay.matches, before.matches);
  assert.equal(afterReplay.xp, before.xp);
  assert.equal(afterReplay.processedMatches.filter((id) => id === match.matchId).length, 1);
});

test('a non-participant cannot submit or be added to the match', async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({})]);
  const a = await makeUser('Actual Player');
  const b = await makeUser('Actual Rival');
  const outsider = await makeUser('Outside Player');
  const match = await makeMatch([
    { userId: a.user.id, name: a.user.name },
    { userId: b.user.id, name: b.user.name },
  ]);
  const response = await submit(outsider.token, match.matchId, []);
  assert.equal(response.status, 403);
  const saved = await Match.findOne({ matchId: match.matchId }).lean();
  assert.equal(saved.players.length, 2);
  assert.ok(!saved.players.some((player) => player.userId === outsider.user.id));
});

test('unanswered questions are stored explicitly without inferred points', async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({})]);
  const player = await makeUser('No Answer Player');
  const match = await makeMatch([
    { userId: player.user.id, name: player.user.name },
    { userId: 'bot', name: 'Practice Bot' },
  ], 'bot');
  const response = await submit(player.token, match.matchId, [], { opponentAnswers: [] });
  assert.equal(response.status, 200);
  const saved = await Match.findOne({ matchId: match.matchId }).lean();
  assert.equal(saved.players[0].answers.length, 3);
  for (const answer of saved.players[0].answers) {
    assert.equal(answer.answered, false);
    assert.equal(answer.choice, null);
    assert.equal(answer.correct, false);
    assert.equal(answer.points, 0);
    assert.equal(answer.time, null);
    assert.equal(Object.hasOwn(answer, 'userId'), false);
    assert.equal(Object.hasOwn(answer, 'matchId'), false);
    assert.equal(Object.hasOwn(answer, 'categoryId'), false);
  }
});

test('match creation stores the second real user and rejects self-opponents', async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), Question.deleteMany({})]);
  const a = await makeUser('Host Player');
  const b = await makeUser('Second Player');
  await Question.insertMany([0, 1, 2].map((i) => ({
    id: `create-question-${i}`, categoryId: 'test-category',
    text: `Published question ${i} with enough words`, options: ['a', 'b', 'c', 'd'],
    answer: 0, difficulty: 'easy', status: 'published',
  })));
  const created = await request(app).post('/api/matches/create')
    .set('Authorization', `Bearer ${a.token}`)
    .send({ categoryId: 'test-category', mode: 'live', opponent: { id: b.user.id, name: 'Forged name' } });
  assert.equal(created.status, 201);
  const saved = await Match.findOne({ matchId: created.body.matchId }).lean();
  assert.equal(saved.players[1].userId, b.user.id);
  assert.equal(saved.players[1].name, b.user.name);

  const self = await request(app).post('/api/matches/create')
    .set('Authorization', `Bearer ${a.token}`)
    .send({ categoryId: 'test-category', mode: 'live', opponent: { id: a.user.id } });
  assert.equal(self.status, 400);
});
