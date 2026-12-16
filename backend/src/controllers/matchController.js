import mongoose from 'mongoose';
import { Match } from '../models/Match.js';
import { MatchDraft } from '../models/MatchDraft.js';
import { Question } from '../models/Question.js';
import { User } from '../models/User.js';
import { calculateMatchProgress, scorePoints, tierFor } from '../services/xpService.js';

const QUESTION_SECONDS = 15;

function normalizeAnswers(match, answers = []) {
  if (!Array.isArray(answers)) throw Object.assign(new Error('answers must be an array'), { status: 400 });
  const byQuestion = new Map(answers.map((answer) => [String(answer.questionId), answer]));
  return match.questions.map((question, q) => {
    const submitted = byQuestion.get(String(question.id));
    const rawChoice = submitted?.choice;
    const choice = Number.isInteger(rawChoice) && rawChoice >= 0 && rawChoice < question.options.length ? rawChoice : null;
    if (rawChoice !== undefined && rawChoice !== null && choice === null) {
      throw Object.assign(new Error('An answer choice is invalid.'), { status: 400 });
    }
    const rawTime = submitted?.time;
    const parsedTime = rawTime == null ? null : Number(rawTime);
    if (parsedTime !== null && (!Number.isFinite(parsedTime) || parsedTime < 0 || parsedTime > QUESTION_SECONDS)) {
      throw Object.assign(new Error('Answer time is invalid.'), { status: 400 });
    }
    const time = parsedTime;
    if (choice !== null && (!Number.isFinite(time) || time < 0 || time > QUESTION_SECONDS)) {
      throw Object.assign(new Error('Answer time is invalid.'), { status: 400 });
    }
    const correct = choice !== null && choice === question.answer;
    return {
      questionId: String(question.id), q, choice, answered: choice !== null,
      correct, points: correct ? scorePoints(QUESTION_SECONDS - time, QUESTION_SECONDS) : 0, time,
    };
  });
}

function answerSummary(answers) {
  return {
    score: answers.reduce((sum, answer) => sum + answer.points, 0),
    correct: answers.filter((answer) => answer.correct).length,
    total: answers.length,
    quick: answers.filter((answer) => answer.correct && answer.time < 3).length,
  };
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export async function createMatch(req, res, next) {
  try {
    const { categoryId, mode = 'live', opponent } = req.body;
    const count = 6;

    if (!categoryId) {
      return res.status(400).json({ ok: false, message: 'categoryId is required' });
    }
    if (!['live', 'bot'].includes(mode)) return res.status(400).json({ ok: false, message: 'Invalid match mode.' });

    let opponentRecord = null;
    if (mode === 'bot') {
      opponentRecord = { userId: 'bot', name: opponent?.name || 'Practice Bot', avatarColor: opponent?.avatarColor, score: 0 };
    } else if (opponent?.id) {
      const requestedId = String(opponent.id);
      if (requestedId === req.user._id.toString()) {
        return res.status(400).json({ ok: false, message: 'You cannot play against yourself.' });
      }
      if (!mongoose.isValidObjectId(requestedId)) return res.status(400).json({ ok: false, message: 'Opponent userId is invalid.' });
      const opponentUser = await User.findById(requestedId);
      if (!opponentUser) return res.status(404).json({ ok: false, message: 'Opponent user not found.' });
      opponentRecord = {
        userId: opponentUser._id.toString(), name: opponentUser.name,
        avatarColor: opponentUser.avatarColor, score: 0,
      };
    }

    const pool = await Question.find({
      categoryId,
      status: 'published',
    }).lean();

    if (pool.length < 3) {
      return res.status(400).json({
        ok: false,
        message: 'Category does not have enough published questions to start a duel.',
      });
    }

    const shuffledQuestions = shuffle(pool)
      .slice(0, count)
      .map((item) => {
        const order = shuffle(item.options.map((text, i) => ({ text, i })));
        return {
          id: item.id,
          categoryId: item.categoryId,
          text: item.text,
          difficulty: item.difficulty,
          options: order.map((o) => o.text),
          answer: order.findIndex((o) => o.i === item.answer),
        };
      });

    const matchId = `m_${Math.random().toString(36).substring(2, 9)}${Date.now().toString(36).slice(-3)}`;

    const match = await Match.create({
      matchId,
      categoryId,
      mode,
      status: 'in_progress',
      players: [
        {
          userId: req.user._id.toString(),
          name: req.user.name,
          avatarColor: req.user.avatarColor,
          score: 0,
        },
        ...(opponentRecord ? [opponentRecord] : []),
      ],
      questions: shuffledQuestions,
    });

    res.status(201).json({
      ok: true,
      matchId: match.matchId,
      categoryId,
      questions: shuffledQuestions,
    });
  } catch (err) {
    next(err);
  }
}

export async function recordMatch(req, res, next) {
  try {
    const userId = req.user._id.toString();
    const { matchId } = req.body;
    if (!matchId) return res.status(400).json({ ok: false, message: 'matchId is required.' });
    const match = await Match.findOne({ matchId });
    if (!match) return res.status(404).json({ ok: false, message: 'Match not found.' });
    const player = match.players.find((entry) => entry.userId === userId);
    if (!player) return res.status(403).json({ ok: false, message: 'You are not a participant in this match.' });

    let answers;
    try { answers = normalizeAnswers(match, req.body.answers); }
    catch (error) { return res.status(error.status || 400).json({ ok: false, message: error.message }); }
    const forfeited = !!req.body.forfeited;
    if (!player.submittedAt) {
      const update = {
        'players.$[player].answers': answers,
        'players.$[player].score': answerSummary(answers).score,
        'players.$[player].forfeited': forfeited,
        'players.$[player].submittedAt': new Date(),
      };
      const filter = {
        matchId,
        players: { $elemMatch: { userId, submittedAt: { $exists: false } } },
      };
      await Match.updateOne(filter, { $set: update }, { arrayFilters: [{ 'player.userId': userId, 'player.submittedAt': { $exists: false } }] });
    }

    // Bot answers are raw browser choices; all correctness and points are recomputed here.
    if (match.mode === 'bot') {
      const bot = match.players.find((entry) => entry.userId === 'bot');
      if (bot && !bot.submittedAt) {
        let botAnswers;
        try { botAnswers = normalizeAnswers(match, req.body.opponentAnswers || []); }
        catch (error) { return res.status(error.status || 400).json({ ok: false, message: error.message }); }
        await Match.updateOne(
          { matchId, players: { $elemMatch: { userId: 'bot', submittedAt: { $exists: false } } } },
          { $set: {
            'players.$[player].answers': botAnswers,
            'players.$[player].score': answerSummary(botAnswers).score,
            'players.$[player].submittedAt': new Date(),
          } },
          { arrayFilters: [{ 'player.userId': 'bot', 'player.submittedAt': { $exists: false } }] },
        );
      }
    }

    const completed = await Match.findOne({ matchId });
    const allSubmitted = completed.players.length >= 2 && completed.players.every((entry) => !!entry.submittedAt);
    if (!allSubmitted) {
      await MatchDraft.deleteOne({ userId });
      return res.json({ ok: true, pending: true, matchId });
    }

    const summaries = completed.players.map((entry) => answerSummary(entry.answers));
    const winnerId = completed.players[0].forfeited !== completed.players[1].forfeited
      ? completed.players[completed.players[0].forfeited ? 1 : 0].userId
      : summaries[0].score === summaries[1].score ? null
        : completed.players[summaries[0].score > summaries[1].score ? 0 : 1].userId;
    const statOutcomes = new Map();
    for (let i = 0; i < completed.players.length; i += 1) {
      const entry = completed.players[i];
      if (entry.userId === 'bot') continue;
      const other = completed.players[1 - i];
      const outcome = calculateMatchProgress(
        (await User.findById(entry.userId))?.toObject() || {},
        {
          matchId,
          categoryId: completed.categoryId,
          myScore: summaries[i].score,
          oppScore: summaries[1 - i].score,
          correct: summaries[i].correct,
          total: summaries[i].total,
          quick: summaries[i].quick,
          mode: completed.mode,
          oppName: other.name,
          forfeited: entry.forfeited,
          oppForfeit: other.forfeited,
        },
      );
      const updated = await User.updateOne(
        { _id: entry.userId, processedMatches: { $ne: matchId } },
        { $set: outcome.updatedStats, $addToSet: { processedMatches: matchId } },
      );
      const user = await User.findById(entry.userId);
      if (updated.modifiedCount) {
        entry.result = outcome.result;
        entry.xpGained = outcome.xpGained;
      } else {
        const prior = user?.history?.find((item) => item.matchId === matchId);
        entry.result = prior?.result || entry.result || outcome.result;
        entry.xpGained = prior?.xp ?? entry.xpGained ?? 0;
      }
      statOutcomes.set(entry.userId, { outcome, user });
    }

    await Match.updateOne({ matchId }, { $set: {
      status: 'completed', winnerId, completedAt: completed.completedAt || new Date(),
      'players.0.result': completed.players[0].result,
      'players.0.xpGained': completed.players[0].xpGained,
      'players.1.result': completed.players[1].result,
      'players.1.xpGained': completed.players[1].xpGained,
    } });
    await MatchDraft.deleteOne({ userId });

    const own = statOutcomes.get(userId);
    const ownEntry = completed.players.find((entry) => entry.userId === userId);
    const ownUser = own?.user;
    const currentTier = tierFor(ownUser?.xp || 0);
    res.json({
      ok: true, pending: false,
      result: ownEntry.result || own?.outcome.result,
      xpGained: ownEntry.xpGained ?? own?.outcome.xpGained ?? 0,
      breakdown: own?.outcome.breakdown || {},
      newBadges: own?.outcome.newBadges || [],
      streak: own?.outcome.streak || ownUser?.streak || 0,
      after: { xp: ownUser?.xp || 0, tier: currentTier },
    });
  } catch (err) {
    next(err);
  }
}

// Disconnect Persistence Endpoints (Phase 2 & NFR-04)
export async function saveDraft(req, res, next) {
  try {
    const userId = req.user._id.toString();
    const {
      categoryId,
      mode = 'live',
      oppName = 'Opponent',
      myScore = 0,
      oppScore = 0,
      correct = 0,
      total = 6,
      quick = 0,
    } = req.body;

    const draft = await MatchDraft.findOneAndUpdate(
      { userId },
      {
        userId,
        categoryId,
        mode,
        oppName,
        myScore,
        oppScore,
        correct,
        total,
        quick,
        savedAt: new Date(),
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.json({ ok: true, draft: draft.toJSON() });
  } catch (err) {
    next(err);
  }
}

export async function getDraft(req, res, next) {
  try {
    const userId = req.user._id.toString();
    const draft = await MatchDraft.findOne({ userId }).lean();

    res.json({ ok: true, draft: draft || null });
  } catch (err) {
    next(err);
  }
}

export async function clearDraft(req, res, next) {
  try {
    const userId = req.user._id.toString();
    await MatchDraft.deleteOne({ userId });

    res.json({ ok: true, message: 'Draft cleared.' });
  } catch (err) {
    next(err);
  }
}

export async function recoverDraft(req, res, next) {
  try {
    const userId = req.user._id.toString();
    const draft = await MatchDraft.findOne({ userId });

    if (!draft) {
      return res.json({ ok: true, recovered: false, summary: null });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ ok: false, message: 'User not found' });
    }

    // Recover match as forfeited so the player keeps earned score & daily streak
    const outcome = calculateMatchProgress(user.toObject(), {
      ...draft.toObject(),
      forfeited: true,
    });

    Object.assign(user, outcome.updatedStats);
    await user.save();

    await MatchDraft.deleteOne({ userId });

    res.json({
      ok: true,
      recovered: true,
      summary: {
        result: outcome.result,
        xpGained: outcome.xpGained,
        breakdown: outcome.breakdown,
        streak: outcome.streak,
        newBadges: outcome.newBadges,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getHistory(req, res, next) {
  try {
    const user = await User.findById(req.user._id).select('history').lean();
    res.json({ ok: true, history: user?.history || [] });
  } catch (err) {
    next(err);
  }
}
