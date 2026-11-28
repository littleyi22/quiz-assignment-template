// 線上測驗後端（Cloudflare Worker + D1）
// 學生 API：/quiz/api/assignment/:code、/quiz/api/start、/quiz/api/answer、/quiz/api/submit
// 老師 API：/quiz/api/teacher/*（需登入）

const API = '/quiz/api';
const MODES = ['instant', 'full'];
const SUBMIT_GRACE_MS = 10 * 60 * 1000; // 截止後 10 分鐘內仍可交卷（給作答中的學生）
const TEACHER_TOKEN_HOURS = 12;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (path === '/quiz') return Response.redirect(`${url.origin}/quiz/${url.search}`, 301);
    if (!path.startsWith(API)) return env.ASSETS.fetch(request);

    try {
      return await route(request, env, path.slice(API.length), url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: '伺服器發生錯誤，請稍後再試。' }, 500);
    }
  }
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

async function body(request) {
  try { return await request.json(); } catch { fail(400, '資料格式錯誤。'); }
}

const nowIso = () => new Date().toISOString();

const aiEnabled = env => env.ENABLE_GEMINI === 'true' && Boolean(env.GEMINI_API_KEY?.trim());

async function route(request, env, p, url) {
  const m = request.method;
  let match;

  // ---------- 學生端 ----------
  if (m === 'GET' && (match = p.match(/^\/assignment\/([A-Za-z0-9]{6})$/))) {
    return json(await getAssignmentForStudent(env, match[1].toUpperCase()));
  }
  if (m === 'POST' && p === '/start') return json(await startAttempt(env, await body(request)));
  if (m === 'POST' && p === '/answer') return json(await saveAnswer(env, await body(request)));
  if (m === 'POST' && p === '/submit') return json(await submitAttempt(env, await body(request)));
  if (m === 'POST' && p === '/remedial/check') return json(await checkRemedial(env, await body(request)));
  if (p.startsWith('/ai-') && !aiEnabled(env)) fail(404, '這個站點未啟用 AI 輔助。');
  if (m === 'POST' && p === '/ai-explain') return json(await aiExplain(env, await body(request)));
  if (m === 'POST' && p === '/ai-similar') return json(await aiSimilarQuestion(env, await body(request)));
  if (m === 'POST' && p === '/ai-similar/check') return json(await checkAiSimilar(env, await body(request)));

  // ---------- Agent 出題（API 金鑰） ----------
  if (p.startsWith('/agent/')) {
    await requireAgent(request, env);
    if (m === 'POST' && p === '/agent/quizzes') return json(await agentCreateQuiz(env, await body(request), url), 201);
    if (m === 'GET' && p === '/agent/quizzes') return json(await listQuizzes(env));
    if (m === 'POST' && p === '/agent/assignments') {
      const b = await body(request);
      const { code } = await createAssignment(env, { ...b, modes: b.modes || MODES });
      const created = await getAssignment(env, code);
      return json({ ...links(url, code), opensAt: created.opens_at, closesAt: created.closes_at }, 201);
    }
    if (m === 'GET' && (match = p.match(/^\/agent\/assignments\/([A-Z0-9]{6})\/summary$/))) {
      return json(await agentSummary(env, match[1]));
    }
    fail(404, '找不到這個功能。');
  }

  // ---------- 老師端 ----------
  if (m === 'POST' && p === '/teacher/login') return json(await teacherLogin(env, await body(request)));
  if (p.startsWith('/teacher/')) {
    await requireTeacher(request, env);
    if (m === 'GET' && p === '/teacher/config') return json({ aiEnabled: aiEnabled(env) });
    if (m === 'GET' && p === '/teacher/quizzes') return json(await listQuizzes(env));
    if (m === 'GET' && p === '/teacher/assignments') return json(await listAssignments(env));
    if (m === 'POST' && p === '/teacher/assignments') return json(await createAssignment(env, await body(request)));
    if ((match = p.match(/^\/teacher\/assignments\/([A-Z0-9]{6})$/))) {
      if (m === 'PATCH') return json(await updateAssignment(env, match[1], await body(request)));
      if (m === 'DELETE') return json(await deleteAssignment(env, match[1]));
    }
    if (m === 'GET' && (match = p.match(/^\/teacher\/assignments\/([A-Z0-9]{6})\/report$/))) {
      return json(await getReport(env, match[1]));
    }
    if (m === 'POST' && (match = p.match(/^\/teacher\/assignments\/([A-Z0-9]{6})\/bonus$/))) {
      return json(await toggleAssignmentBonus(env, match[1], await body(request)));
    }
  }
  fail(404, '找不到這個功能。');
}

// =====================================================================
// 共用
// =====================================================================

async function getAssignment(env, code) {
  const a = await env.DB.prepare('SELECT * FROM assignments WHERE code = ?').bind(code).first();
  if (!a) fail(404, '找不到這份考卷，請確認連結是否正確。');
  return a;
}

function assignmentStatus(a, now = Date.now()) {
  if (!a.is_open) return 'closed';
  if (a.opens_at && now < Date.parse(a.opens_at)) return 'not_started';
  if (a.closes_at && now > Date.parse(a.closes_at)) return 'closed';
  return 'open';
}

async function getQuestions(env, quizId) {
  const { results } = await env.DB.prepare('SELECT * FROM questions WHERE quiz_id = ? ORDER BY sort').bind(quizId).all();
  return results.map(q => ({ ...q, options: JSON.parse(q.options) }));
}

async function getRemedialMap(env, quizId) {
  try {
    const { results } = await env.DB.prepare('SELECT * FROM remedial_questions WHERE quiz_id = ?').bind(quizId).all();
    return new Map(results.map(r => [r.qid, { ...r, options: JSON.parse(r.options) }]));
  } catch {
    return new Map();
  }
}

const publicQuestion = q => ({ id: q.qid, part: q.part, tag: q.tag, title: q.title, options: q.options });


function parseBonusQids(a) {
  return new Set(String(a?.bonus_qids || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0));
}

async function getAttemptByToken(env, token) {
  if (typeof token !== 'string' || token.length < 20) fail(400, '作答憑證無效，請重新進入考卷。');
  const at = await env.DB.prepare('SELECT * FROM attempts WHERE token = ?').bind(token).first();
  if (!at) fail(404, '找不到作答紀錄，請重新進入考卷。');
  return at;
}

function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
}

// =====================================================================
// 學生端
// =====================================================================

async function getAssignmentForStudent(env, code) {
  const a = await getAssignment(env, code);
  const quiz = await env.DB.prepare('SELECT title FROM quizzes WHERE id = ?').bind(a.quiz_id).first();
  const status = assignmentStatus(a);
  const out = {
    code: a.code, title: a.title, quizTitle: quiz?.title || '', modes: a.modes.split(','),
    opensAt: a.opens_at, closesAt: a.closes_at, status, aiEnabled: aiEnabled(env), requireSimilar: aiEnabled(env) && !!a.require_similar
  };
  if (status === 'open') {
    const qs = await getQuestions(env, a.quiz_id);
    out.questions = qs.map(publicQuestion);
    out.pointsPerQuestion = qs.length ? Math.round(100 / qs.length * 100) / 100 : 0;
  }
  return out;
}

async function startAttempt(env, b) {
  const code = String(b.code || '').toUpperCase();
  const className = cleanText(b.className, 20);
  const name = cleanText(b.name, 20);
  const seat = Number.parseInt(b.seat, 10);
  if (!className) fail(400, '請填寫班級。');
  if (!Number.isInteger(seat) || seat < 1 || seat > 99) fail(400, '座號請填 1～99 的數字。');
  if (!name) fail(400, '請填寫作答代號。');

  const a = await getAssignment(env, code);
  const status = assignmentStatus(a);
  if (status === 'not_started') fail(403, '這份考卷還沒開放作答。');
  if (status === 'closed') fail(403, '這份考卷已經截止。');
  const modes = a.modes.split(',');
  let mode = MODES.includes(b.mode) ? b.mode : modes[0];
  if (!modes.includes(mode)) fail(400, '老師沒有開放這個作答模式。');

  const { results: prev } = await env.DB.prepare(
    'SELECT * FROM attempts WHERE assignment_code = ? AND class_name = ? AND seat = ? ORDER BY attempt_no'
  ).bind(code, className, seat).all();

  const latest = prev.at(-1);
  if (latest && (latest.token !== b.resumeToken || latest.student_name !== name)) {
    fail(409, '此班級代碼與座號已有作答紀錄，請使用原瀏覽器與作答代號繼續。');
  }
  const first = prev.find(x => x.attempt_no === 1);
  const firstInfo = first?.submitted_at ? { score: first.score, submittedAt: first.submitted_at } : null;

  // 尚未交卷的作答 → 接續作答（不另開新卷，避免同時開兩份卷查答案）
  const open = prev.find(x => !x.submitted_at);
  if (open) {
    return { ...(await attemptState(env, open, a)), resumed: true, first: firstInfo };
  }

  const attemptNo = (latest?.attempt_no || 0) + 1;
  const token = crypto.randomUUID() + crypto.randomUUID().slice(0, 8);
  await env.DB.prepare(
    'INSERT INTO attempts (assignment_code, class_name, seat, student_name, mode, attempt_no, token, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(code, className, seat, name, mode, attemptNo, token, nowIso()).run();
  const at = await getAttemptByToken(env, token);
  return { ...(await attemptState(env, at, a)), resumed: false, first: firstInfo };
}

async function attemptState(env, at, a) {
  const qs = await getQuestions(env, a.quiz_id);
  const byId = new Map(qs.map(q => [q.qid, q]));
  const { results } = await env.DB.prepare('SELECT qid, choice, is_correct FROM answers WHERE attempt_id = ?').bind(at.id).all();
  const answers = {};
  for (const r of results) {
    if (r.choice == null) continue;
    const q = byId.get(r.qid);
    answers[r.qid] = at.mode === 'instant'
      ? { choice: r.choice, correct: !!r.is_correct, answer: q?.answer, explanation: q?.explanation }
      : { choice: r.choice };
  }
  const { results: simRows } = await env.DB.prepare('SELECT DISTINCT qid FROM ai_similar_attempts WHERE attempt_id = ?').bind(at.id).all();
  return {
    token: at.token, mode: at.mode, attemptNo: at.attempt_no, counted: at.attempt_no === 1,
    className: at.class_name, seat: at.seat, name: at.student_name, answers,
    similarDoneQids: simRows.map(r => r.qid)
  };
}

async function saveAnswer(env, b) {
  const at = await getAttemptByToken(env, b.token);
  if (at.submitted_at) fail(409, '這份試卷已經交卷。');
  const a = await getAssignment(env, at.assignment_code);
  if (assignmentStatus(a) !== 'open') fail(403, '考卷已截止，無法再作答。');

  const qid = Number.parseInt(b.qid, 10);
  const choice = Number.parseInt(b.choice, 10);
  if (![0, 1, 2, 3].includes(choice)) fail(400, '選項不正確。');
  const q = await env.DB.prepare('SELECT answer, explanation FROM questions WHERE quiz_id = ? AND qid = ?').bind(a.quiz_id, qid).first();
  if (!q) fail(400, '題號不正確。');
  const isCorrect = choice === q.answer ? 1 : 0;

  if (at.mode === 'instant') {
    // 即時核對：第一次選擇即鎖定
    await env.DB.prepare(
      'INSERT OR IGNORE INTO answers (attempt_id, qid, choice, is_correct, answered_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(at.id, qid, choice, isCorrect, nowIso()).run();
    const saved = await env.DB.prepare('SELECT choice, is_correct FROM answers WHERE attempt_id = ? AND qid = ?').bind(at.id, qid).first();
    return { locked: true, choice: saved.choice, correct: !!saved.is_correct, answer: q.answer, explanation: q.explanation };
  }

  // 全部做完再核對：可改答案，只回報已儲存，不透露對錯
  await env.DB.prepare(
    `INSERT INTO answers (attempt_id, qid, choice, is_correct, answered_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (attempt_id, qid) DO UPDATE SET choice = excluded.choice, is_correct = excluded.is_correct, answered_at = excluded.answered_at`
  ).bind(at.id, qid, choice, isCorrect, nowIso()).run();
  return { saved: true };
}

const correctCountSql = `(
  SELECT COUNT(*) FROM assignments a JOIN questions q ON q.quiz_id = a.quiz_id
  LEFT JOIN answers n ON n.attempt_id = attempts.id AND n.qid = q.qid
  WHERE a.code = attempts.assignment_code
    AND (instr(',' || a.bonus_qids || ',', ',' || q.qid || ',') > 0 OR n.choice = q.answer)
)`;
const scoreSql = `CAST(ROUND(100.0 * correct_count / (
  SELECT COUNT(*) FROM assignments a JOIN questions q ON q.quiz_id = a.quiz_id
  WHERE a.code = attempts.assignment_code
)) AS INTEGER)`;

async function submitAttempt(env, b) {
  const at = await getAttemptByToken(env, b.token);
  const a = await getAssignment(env, at.assignment_code);
  const qs = await getQuestions(env, a.quiz_id);

  if (!at.submitted_at) {
    if (!a.is_open) fail(403, '老師已關閉這份考卷，無法交卷。');
    if (a.closes_at && Date.now() > Date.parse(a.closes_at) + SUBMIT_GRACE_MS) fail(403, '已超過交卷時間。');

    const stmts = [];
    const now = nowIso();
    // 全部做完再核對：以交卷時送來的答案為準
    if (at.mode === 'full' && b.answers && typeof b.answers === 'object') {
      for (const q of qs) {
        const c = Number.parseInt(b.answers[q.qid], 10);
        if (![0, 1, 2, 3].includes(c)) continue;
        stmts.push(env.DB.prepare(
          `INSERT INTO answers (attempt_id, qid, choice, is_correct, answered_at)
           SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM attempts WHERE id = ? AND submitted_at IS NULL)
           ON CONFLICT (attempt_id, qid) DO UPDATE SET choice = excluded.choice, is_correct = excluded.is_correct, answered_at = excluded.answered_at`
        ).bind(at.id, q.qid, c, c === q.answer ? 1 : 0, now, at.id));
      }
    }
    stmts.push(
      env.DB.prepare(`UPDATE attempts SET correct_count = ${correctCountSql}, submitted_at = ?
        WHERE id = ? AND submitted_at IS NULL`).bind(now, at.id),
      env.DB.prepare(`UPDATE attempts SET score = ${scoreSql} WHERE id = ?`).bind(at.id)
    );
    await env.DB.batch(stmts);
  }
  const [attemptRows, answerRows] = await env.DB.batch([
    env.DB.prepare('SELECT t.*, a.bonus_qids FROM attempts t JOIN assignments a ON a.code = t.assignment_code WHERE t.id = ?').bind(at.id),
    env.DB.prepare('SELECT qid, choice FROM answers WHERE attempt_id = ?').bind(at.id)
  ]);
  const done = attemptRows.results[0];
  const chosen = new Map(answerRows.results.map(r => [r.qid, r.choice]));
  const bonusSet = parseBonusQids(done);
  const remedialMap = await getRemedialMap(env, a.quiz_id);
  const { results: simRows } = await env.DB.prepare('SELECT DISTINCT qid FROM ai_similar_attempts WHERE attempt_id = ?').bind(at.id).all();
  return {
    score: done.score, correctCount: done.correct_count, total: qs.length,
    attemptNo: done.attempt_no, counted: done.attempt_no === 1, submittedAt: done.submitted_at,
    similarDoneQids: simRows.map(r => r.qid),
    results: qs.map(q => {
      const c = chosen.has(q.qid) ? chosen.get(q.qid) : null;
      const isBonus = bonusSet.has(q.qid);
      const correct = isBonus || c === q.answer;
      const rq = !correct ? remedialMap.get(q.qid) : null;
      return {
        id: q.qid, choice: c, answer: q.answer, correct, ...(isBonus ? { bonus: true } : {}), explanation: q.explanation,
        ...(rq ? { remedial: { id: rq.qid, tag: rq.tag, title: rq.title, options: rq.options } } : {})
      };
    })
  };
}

async function checkRemedial(env, b) {
  const at = await getAttemptByToken(env, b.token);
  if (!at.submitted_at) fail(409, '請先全部送出試卷後，再進行錯題模擬練習。');
  const a = await getAssignment(env, at.assignment_code);
  const qid = Number.parseInt(b.qid, 10);
  const choice = Number.parseInt(b.choice, 10);
  if (![0, 1, 2, 3].includes(choice)) fail(400, '選項不正確。');
  const rq = await env.DB.prepare('SELECT answer, explanation FROM remedial_questions WHERE quiz_id = ? AND qid = ?')
    .bind(a.quiz_id, qid).first();
  if (!rq) fail(404, '找不到這題的模擬練習題。');
  return { qid, choice, correct: choice === rq.answer, answer: rq.answer, explanation: rq.explanation };
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<u>(.*?)<\/u>/gi, '【$1】')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

async function callGemini(env, systemPrompt, contents, opts = {}) {
  if (!env.GEMINI_API_KEY) fail(503, 'AI 解題服務尚未設定金鑰，請老師於後端設定 GEMINI_API_KEY。');
  const primary = (env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
  const fallbacks = (env.GEMINI_FALLBACK_MODELS || 'gemini-2.5-flash,gemini-2.5-flash-lite,gemini-flash-latest')
    .split(',').map(s => s.trim()).filter(Boolean);
  const models = [...new Set([primary, ...fallbacks])];

  const generationConfig = {
    temperature: opts.temperature ?? 0.35,
    maxOutputTokens: opts.maxOutputTokens ?? 1200,
    thinkingConfig: { thinkingBudget: opts.thinkingBudget ?? 0 }
  };
  if (opts.jsonMode) generationConfig.responseMimeType = 'application/json';

  const payload = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents,
    generationConfig
  });

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY
        },
        body: payload
      });
    } catch {
      fail(502, '連線 AI 解題服務失敗，請稍後再試。');
    }

    const data = await res.json().catch(() => ({}));
    if (res.status === 404 && i < models.length - 1) {
      console.warn(`Gemini model ${model} returned 404, falling back to next model.`);
      continue;
    }
    if (!res.ok) {
      console.error('Gemini API error:', model, res.status);
      if (res.status === 429) fail(429, '目前使用人數較多，請稍候幾秒再試一次。');
      fail(502, 'AI 解題服務暫時無法回應，請稍後再試。');
    }
    const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
    if (!text) fail(502, 'AI 沒有產生解題內容，請稍後再試。');
    return text;
  }
  fail(502, 'AI 解題服務模型暫時無法使用，請稍後再試。');
}

async function aiExplain(env, b) {
  const at = await getAttemptByToken(env, b.token);
  const a = await getAssignment(env, at.assignment_code);
  const qid = Number.parseInt(b.qid, 10);
  if (!Number.isInteger(qid) || qid <= 0) fail(400, '題號不正確。');
  const isRemedial = b.isRemedial ? 1 : 0;

  let qRow;
  let choice = -1;
  if (isRemedial) {
    if (!at.submitted_at) fail(403, '請先交卷後再使用錯題練習 AI 解題。');
    qRow = await env.DB.prepare(
      'SELECT tag, title, options, answer, explanation FROM remedial_questions WHERE quiz_id = ? AND qid = ?'
    ).bind(a.quiz_id, qid).first();
    if (!qRow) fail(404, '找不到這題的模擬練習題。');
    const c = Number.parseInt(b.choice, 10);
    if ([0, 1, 2, 3].includes(c)) choice = c;
  } else {
    qRow = await env.DB.prepare(
      'SELECT tag, title, options, answer, explanation FROM questions WHERE quiz_id = ? AND qid = ?'
    ).bind(a.quiz_id, qid).first();
    if (!qRow) fail(404, '找不到這道題目。');
    const ansRow = await env.DB.prepare(
      'SELECT choice FROM answers WHERE attempt_id = ? AND qid = ?'
    ).bind(at.id, qid).first();
    if (at.mode === 'instant') {
      if (!at.submitted_at && (ansRow?.choice == null)) fail(403, '請先作答這一題，才能查看 AI 解題。');
    } else if (!at.submitted_at) {
      fail(403, '請先送出試卷後，再查看 AI 解題。');
    }
    if (ansRow?.choice != null && [0, 1, 2, 3].includes(ansRow.choice)) choice = ansRow.choice;
  }

  // 記錄每題 AI 解題點擊統計（供老師後台檢視熱點）
  await env.DB.prepare(
    `INSERT INTO ai_explain_logs (assignment_code, attempt_id, qid, is_remedial, clicks, last_clicked_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT (attempt_id, qid, is_remedial) DO UPDATE SET clicks = clicks + 1, last_clicked_at = excluded.last_clicked_at`
  ).bind(at.assignment_code, at.id, qid, isRemedial, nowIso()).run();

  const followUp = cleanText(b.question || '', 200);
  const opts = JSON.parse(qRow.options);
  const L = ['A', 'B', 'C', 'D'];
  const ansLetter = L[qRow.answer] || '?';
  const studentStatus = choice >= 0
    ? `學生選擇了 (${L[choice]}) ${stripHtml(opts[choice])}，結果：${choice === qRow.answer ? '答對' : '答錯'}。`
    : '學生本題未作答。';

  // 若為首次一鍵解題，先查 D1 快取（同題同選項只生成一次）
  if (!followUp) {
    const cached = await env.DB.prepare(
      'SELECT content FROM ai_explanations WHERE quiz_id = ? AND qid = ? AND choice = ? AND is_remedial = ?'
    ).bind(a.quiz_id, qid, choice, isRemedial).first();
    if (cached?.content) return { answer: cached.content, cached: true };
  }

  const questionContext = [
    `【考點標籤】${qRow.tag || '一般學科'}`,
    `【題幹】${stripHtml(qRow.title)}`,
    '【選項】',
    ...opts.map((o, idx) => `(${L[idx]}) ${stripHtml(o)}`),
    `【標準答案】(${ansLetter})`,
    qRow.explanation ? `【老師參考解析】${stripHtml(qRow.explanation)}` : '',
    `【作答情形】${studentStatus}`
  ].filter(Boolean).join('\n');

  const systemPrompt = [
    '你是一位專業的熟悉不同學科的輔導老師，請一律使用繁體中文（台灣用詞）回答。',
    '嚴格規定：',
    '1. 必須以提供的【標準答案】與【老師參考解析】為準，不可與標準答案矛盾，也不可編造不存在的典故或出處。',
    '2. 直接切入重點回答，絕對不要寫「同學你好」、「別灰心」、「沒關係」等任何寒暄或鼓勵開場白。',
    '3. 學生只能詢問與這道試題相關的學科知識、選項比較或解題技巧；若學生問無關話題，請禮貌引導回到本題。',
    '4. 排版簡潔（可使用項目符號或粗體），方便國中生在手機上閱讀。'
  ].join('\n');

  if (!followUp) {
    const prompt = `${questionContext}\n\n請直接針對這道試題進行全體解析（總字數控制在 180～260 字內，不要任何問候語），依序包含：\n1. **作答診斷**：直接指出誤選選項的盲點或答對關鍵（未作答則簡述切入點）。\n2. **破題關鍵**：說明這題的核心考點與線索。\n3. **選項逐一釐清**：簡潔比較正解與各干擾選項。`;
    const text = await callGemini(env, systemPrompt, [{ role: 'user', parts: [{ text: prompt }] }]);
    await env.DB.prepare(
      'INSERT OR IGNORE INTO ai_explanations (quiz_id, qid, choice, is_remedial, content, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(a.quiz_id, qid, choice, isRemedial, text, nowIso()).run();
    return { answer: text, cached: false };
  }

  // 追問對話（含近期對話上下文）
  const contents = [
    { role: 'user', parts: [{ text: `以下是我們正在討論的試題：\n${questionContext}\n\n請記住這道題目的內容，接下來我會針對這題向你提問。` }] },
    { role: 'model', parts: [{ text: '好的，我已經了解這道題目與你的作答情形，請問你想再深入了解哪個部分？' }] }
  ];
  const rawHistory = Array.isArray(b.history) ? b.history.slice(-6) : [];
  for (const h of rawHistory) {
    if (!h || typeof h.text !== 'string') continue;
    const role = h.role === 'model' ? 'model' : 'user';
    const text = cleanText(h.text, 600);
    if (text) contents.push({ role, parts: [{ text }] });
  }
  contents.push({ role: 'user', parts: [{ text: `${followUp}\n（請直接針對問題回答，字數控制在 180 字以內。）` }] });

  const text = await callGemini(env, systemPrompt, contents);
  return { answer: text, cached: false };
}

async function aiSimilarQuestion(env, b) {
  const at = await getAttemptByToken(env, b.token);
  const a = await getAssignment(env, at.assignment_code);
  const qid = Number.parseInt(b.qid, 10);
  if (!Number.isInteger(qid) || qid <= 0) fail(400, '題號不正確。');
  const variant = Math.min(5, Math.max(1, Number.parseInt(b.variant, 10) || 1));

  const qRow = await env.DB.prepare(
    'SELECT tag, title, options, answer, explanation FROM questions WHERE quiz_id = ? AND qid = ?'
  ).bind(a.quiz_id, qid).first();
  if (!qRow) fail(404, '找不到這道題目。');

  const ansRow = await env.DB.prepare('SELECT choice FROM answers WHERE attempt_id = ? AND qid = ?').bind(at.id, qid).first();
  if (at.mode === 'instant') {
    if (!at.submitted_at && (ansRow?.choice == null)) fail(403, '請先作答這一題，才能練習類似題。');
  } else if (!at.submitted_at) {
    fail(403, '請先送出試卷後，再練習類似題。');
  }

  let sim = await env.DB.prepare(
    'SELECT title, options FROM ai_similar_questions WHERE quiz_id = ? AND qid = ? AND variant = ?'
  ).bind(a.quiz_id, qid, variant).first();

  if (!sim) {
    const prevRows = variant > 1
      ? (await env.DB.prepare('SELECT title FROM ai_similar_questions WHERE quiz_id = ? AND qid = ? AND variant < ?').bind(a.quiz_id, qid, variant).all()).results
      : [];
    const opts = JSON.parse(qRow.options);
    const L = ['A', 'B', 'C', 'D'];
    const systemPrompt = [
      '你是一位熟悉不同學科的四選一題目設計者，請一律使用繁體中文（台灣用詞）。',
      '請嚴格根據「這一道原題」本身所考的核心詞語、成語或知識點，設計一道「同考點、全新例句情境」的四選一類似題，絕對不可跳脫本題去考其他無關的成語或知識點：',
      '1. 若原題為成語／詞語／字義／典故辨析題：必須「沿用原題出現的核心成語或字詞」（例如原題考吉光片羽、殺青、三緘其口、束脩，新題四個選項就必須繼續以這批詞語為核心，各自改寫成全新的生活或閱讀例句），不可擅自換成其他毫不相干的成語！',
      '2. 若原題為文法／修辭／句意推論題：必須緊扣原題同一語法概念、同一修辭法或同一段文意線索，重新設計全新例句與選項。',
      '3. 務必反覆檢核：四個選項中只能有一個完全正確，其餘三個必須有明確的誤用或邏輯錯誤，且四個選項長度均衡、不可照抄原題句子。',
      '4. 必須嚴格回傳 JSON 物件格式：{"title":"題幹","options":["選項A","選項B","選項C","選項D"],"answer":0,"explanation":"解析"}，answer 為 0~3 整數，explanation 簡明說明正解與各選項誤用原因（100～180字）。'
    ].join('\n');
    const avoid = prevRows.length ? `\n\n請避開以下已出過的題目情境（但仍須緊扣原題的核心詞語／考點）：\n${prevRows.map((r, idx) => `${idx + 1}. ${stripHtml(r.title)}`).join('\n')}` : '';
    const prompt = `【考點】${qRow.tag || '一般學科'}\n【原題題幹】${stripHtml(qRow.title)}\n【原題選項】\n${opts.map((o, i) => `(${L[i]}) ${stripHtml(o)}`).join('\n')}\n【原題正解】(${L[qRow.answer]})${qRow.explanation ? `\n【原題解析】${stripHtml(qRow.explanation)}` : ''}${avoid}`;

    const raw = await callGemini(env, systemPrompt, [{ role: 'user', parts: [{ text: prompt }] }], { jsonMode: true, temperature: 0.5, maxOutputTokens: 2048, thinkingBudget: 512 });
    let parsed;
    try {
      const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      parsed = JSON.parse(cleaned);
    } catch {
      fail(502, 'AI 產生類似題格式異常，請再試一次。');
    }
    const title = safeHtml(parsed?.title || '', 1500);
    const simOpts = Array.isArray(parsed?.options) ? parsed.options.map(o => safeHtml(o, 400)).filter(Boolean) : [];
    const ansIdx = Number(parsed?.answer);
    const exp = parsed?.explanation ? safeHtml(parsed.explanation, 1500) : null;
    if (!title || simOpts.length !== 4 || ![0, 1, 2, 3].includes(ansIdx)) {
      fail(502, 'AI 產生類似題內容不完整，請再試一次。');
    }

    await env.DB.prepare(
      'INSERT OR IGNORE INTO ai_similar_questions (quiz_id, qid, variant, title, options, answer, explanation, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(a.quiz_id, qid, variant, title, JSON.stringify(simOpts), ansIdx, exp, nowIso()).run();

    sim = await env.DB.prepare(
      'SELECT title, options FROM ai_similar_questions WHERE quiz_id = ? AND qid = ? AND variant = ?'
    ).bind(a.quiz_id, qid, variant).first();
  }

  const done = await env.DB.prepare(
    'SELECT choice, is_correct FROM ai_similar_attempts WHERE attempt_id = ? AND qid = ? AND variant = ?'
  ).bind(at.id, qid, variant).first();
  let checked = null;
  if (done) {
    const ansRowSim = await env.DB.prepare(
      'SELECT answer, explanation FROM ai_similar_questions WHERE quiz_id = ? AND qid = ? AND variant = ?'
    ).bind(a.quiz_id, qid, variant).first();
    checked = { choice: done.choice, correct: !!done.is_correct, answer: ansRowSim.answer, explanation: ansRowSim.explanation };
  }

  return {
    qid, variant, hasNext: variant < 5,
    title: sim.title, options: JSON.parse(sim.options),
    checked
  };
}

async function checkAiSimilar(env, b) {
  const at = await getAttemptByToken(env, b.token);
  const a = await getAssignment(env, at.assignment_code);
  const qid = Number.parseInt(b.qid, 10);
  const variant = Math.min(5, Math.max(1, Number.parseInt(b.variant, 10) || 1));
  const choice = Number.parseInt(b.choice, 10);
  if (!Number.isInteger(qid) || qid <= 0 || ![0, 1, 2, 3].includes(choice)) fail(400, '作答參數不正確。');

  const answered = await env.DB.prepare(
    'SELECT 1 AS done FROM answers WHERE attempt_id = ? AND qid = ?'
  ).bind(at.id, qid).first();
  if (!at.submitted_at && (at.mode !== 'instant' || !answered)) fail(403, '請先完成這題的作答。');
  const sim = await env.DB.prepare(
    'SELECT answer, explanation FROM ai_similar_questions WHERE quiz_id = ? AND qid = ? AND variant = ?'
  ).bind(a.quiz_id, qid, variant).first();
  if (!sim) fail(404, '找不到這題的 AI 類似題。');

  const isCorrect = choice === sim.answer ? 1 : 0;
  await env.DB.prepare(
    'INSERT OR IGNORE INTO ai_similar_attempts (attempt_id, qid, variant, choice, is_correct, answered_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(at.id, qid, variant, choice, isCorrect, nowIso()).run();

  const saved = await env.DB.prepare(
    'SELECT choice, is_correct FROM ai_similar_attempts WHERE attempt_id = ? AND qid = ? AND variant = ?'
  ).bind(at.id, qid, variant).first();

  return { qid, variant, choice: saved.choice, correct: !!saved.is_correct, answer: sim.answer, explanation: sim.explanation };
}

// =====================================================================
// 老師端
// =====================================================================

const enc = new TextEncoder();
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(env, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode('quiz-assignment:' + env.TEACHER_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function teacherLogin(env, b) {
  if (!env.TEACHER_PASSWORD) fail(503, '尚未設定老師密碼。');
  const pw = String(b.password || '');
  // 以雜湊比較，長度不同也不提早結束
  const [x, y] = await Promise.all([hmac(env, 'pw:' + pw), hmac(env, 'pw:' + env.TEACHER_PASSWORD)]);
  if (!safeEqual(x, y)) {
    await new Promise(r => setTimeout(r, 800));
    fail(401, '密碼錯誤。');
  }
  const exp = Date.now() + TEACHER_TOKEN_HOURS * 3600 * 1000;
  return { token: `${exp}.${await hmac(env, 'session:' + exp)}`, expiresAt: new Date(exp).toISOString() };
}

async function requireTeacher(request, env) {
  if (!env.TEACHER_PASSWORD) fail(503, '尚未設定老師密碼。');
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now() || !safeEqual(sig, await hmac(env, 'session:' + exp))) {
    fail(401, '請重新登入。');
  }
}

// =====================================================================
// Agent 出題
// =====================================================================

async function requireAgent(request, env) {
  if (!env.AGENT_API_KEY) fail(503, '尚未設定 AGENT_API_KEY。');
  const auth = request.headers.get('authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const [x, y] = await Promise.all([hmac(env, 'agent:' + key), hmac(env, 'agent:' + env.AGENT_API_KEY)]);
  if (!safeEqual(x, y)) fail(401, 'API 金鑰錯誤。');
}

function links(url, code) {
  return {
    code,
    studentUrl: `${url.origin}/quiz/?a=${code}`,
    teacherUrl: `${url.origin}/quiz/teacher/`
  };
}

// 題目內容會以 HTML 顯示：只保留少數無屬性的排版標籤，其餘一律轉義
const ALLOWED_TAGS = ['br', 'u', 'b', 'strong', 'em', 'i', 'sub', 'sup'];
function safeHtml(v, max = 4000) {
  const s = String(v ?? '').slice(0, max)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  return s.replace(/&lt;(\/?)([a-z]+)\s*\/?&gt;/gi, (all, slash, tag) =>
    ALLOWED_TAGS.includes(tag.toLowerCase()) ? `<${slash}${tag.toLowerCase()}>` : all);
}

function parseAnswer(v) {
  if (typeof v === 'number' && [0, 1, 2, 3].includes(v)) return v;
  const s = String(v ?? '').trim().toUpperCase();
  if (/^[ABCD]$/.test(s)) return s.charCodeAt(0) - 65;
  if (/^[1-4]$/.test(s)) return Number(s) - 1;
  return null;
}

function parseRemedial(q, n, errors) {
  if (!q || typeof q !== 'object' || !String(q.question ?? '').trim() ||
      !Array.isArray(q.options) || q.options.length !== 4 || q.options.some(o => !String(o ?? '').trim()) ||
      parseAnswer(q.answer) == null) {
    errors.push(`第 ${n} 題的 remedial 必須有題幹、四個選項與正解`);
    return null;
  }
  return {
    tag: q.tag ? cleanText(q.tag, 20) : null,
    title: safeHtml(q.question), options: q.options.map(o => safeHtml(o, 500)),
    answer: parseAnswer(q.answer), explanation: q.explanation ? safeHtml(q.explanation) : null
  };
}

async function agentCreateQuiz(env, b, url) {
  const title = cleanText(b.title, 80);
  if (!title) fail(400, 'title（試卷名稱）必填。');
  const list = b.questions;
  if (!Array.isArray(list) || list.length < 1 || list.length > 100) fail(400, 'questions 需為 1～100 題的陣列。');

  const errors = [];
  const qs = list.map((q, i) => {
    const n = i + 1;
    if (!q || typeof q !== 'object') { errors.push(`第 ${n} 題格式錯誤`); return null; }
    if (!String(q.question ?? q.title ?? '').trim()) errors.push(`第 ${n} 題缺少 question`);
    if (!Array.isArray(q.options) || q.options.length !== 4 || q.options.some(o => !String(o ?? '').trim())) errors.push(`第 ${n} 題 options 必須是 4 個非空白選項`);
    const answer = parseAnswer(q.answer);
    if (answer == null) errors.push(`第 ${n} 題 answer 必須是 A/B/C/D`);
    return {
      qid: n, sort: n,
      part: q.part ? cleanText(q.part, 80) : null,
      tag: q.tag ? cleanText(q.tag, 20) : null,
      remedial: q.remedial == null ? null : parseRemedial(q.remedial, n, errors),
      title: safeHtml(q.question ?? q.title),
      options: (Array.isArray(q.options) ? q.options : []).map(o => safeHtml(o, 500)),
      answer,
      explanation: q.explanation ? safeHtml(q.explanation) : null
    };
  });
  if (errors.length) fail(400, '題目格式有誤：' + errors.slice(0, 10).join('；'));

  const now = nowIso();
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), x => CODE_CHARS[x % CODE_CHARS.length]).join('').toLowerCase();
  const quizId = `q-${now.slice(0, 10).replace(/-/g, '')}-${rand}`;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO quizzes (id, title, created_at) VALUES (?, ?, ?)').bind(quizId, title, now),
    ...qs.map(q => env.DB.prepare(
      'INSERT INTO questions (quiz_id, qid, sort, part, tag, title, options, answer, explanation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(quizId, q.qid, q.sort, q.part, q.tag, q.title, JSON.stringify(q.options), q.answer, q.explanation)),
    ...qs.filter(q => q.remedial).map(({ qid, remedial: r }) => env.DB.prepare(
      'INSERT INTO remedial_questions (quiz_id, qid, tag, title, options, answer, explanation) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(quizId, qid, r.tag, r.title, JSON.stringify(r.options), r.answer, r.explanation))
  ]);

  const counts = [0, 0, 0, 0];
  qs.forEach(q => counts[q.answer]++);
  const out = { quizId, title, questionCount: qs.length, answerDistribution: { A: counts[0], B: counts[1], C: counts[2], D: counts[3] } };

  // 預設同時派卷；assign: false 則只建題庫
  if (b.assign !== false) {
    const a = b.assignment || {};
    const { code } = await createAssignment(env, {
      quizId, title: a.title || title, modes: a.modes || MODES, opensAt: a.opensAt, closesAt: a.closesAt
    });
    const created = await getAssignment(env, code);
    out.opensAt = created.opens_at;
    out.closesAt = created.closes_at;
    Object.assign(out, links(url, code));
  }
  return out;
}

async function agentSummary(env, code) {
  const r = await getReport(env, code);
  const firsts = r.attempts.filter(t => t.attemptNo === 1);
  const done = firsts.filter(t => t.submittedAt);
  const scores = done.map(t => t.score);
  const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length * 10) / 10 : null;
  return {
    assignment: r.assignment,
    submitted: done.length, inProgress: firsts.length - done.length,
    averageScore: avg, maxScore: scores.length ? Math.max(...scores) : null, minScore: scores.length ? Math.min(...scores) : null,
    // Agent 摘要省略作答代號。
    students: done.map(t => ({ className: t.className, seat: t.seat, score: t.score })),
    questions: r.questions.map((q, i) => {
      const counts = [0, 0, 0, 0]; let blank = 0;
      done.forEach(t => { const c = t.answers[q.id]; c == null ? blank++ : counts[c]++; });
      const wrong = r.assignment.bonusQids.includes(q.id) ? 0 : done.length - counts[q.answer];
      return {
        number: i + 1, tag: q.tag, answer: 'ABCD'[q.answer],
        wrongRate: done.length ? Math.round(wrong / done.length * 1000) / 10 : null,
        choices: { A: counts[0], B: counts[1], C: counts[2], D: counts[3], blank }
      };
    })
  };
}

async function listQuizzes(env) {
  const { results } = await env.DB.prepare(
    'SELECT z.id, z.title, COUNT(q.qid) AS questionCount FROM quizzes z LEFT JOIN questions q ON q.quiz_id = z.id GROUP BY z.id ORDER BY z.created_at DESC'
  ).all();
  return { quizzes: results };
}

async function listAssignments(env) {
  const { results } = await env.DB.prepare(`
    SELECT a.*, z.title AS quiz_title,
      (SELECT COUNT(*) FROM attempts t WHERE t.assignment_code = a.code AND t.attempt_no = 1 AND t.submitted_at IS NOT NULL) AS submitted,
      (SELECT COUNT(*) FROM attempts t WHERE t.assignment_code = a.code AND t.attempt_no = 1 AND t.submitted_at IS NULL) AS in_progress,
      (SELECT AVG(score) FROM attempts t WHERE t.assignment_code = a.code AND t.attempt_no = 1 AND t.submitted_at IS NOT NULL) AS avg_score
    FROM assignments a LEFT JOIN quizzes z ON z.id = a.quiz_id
    ORDER BY a.created_at DESC`).all();
  return {
    assignments: results.map(a => ({
      code: a.code, quizId: a.quiz_id, quizTitle: a.quiz_title, title: a.title, modes: a.modes.split(','),
      opensAt: a.opens_at, closesAt: a.closes_at, isOpen: !!a.is_open, requireSimilar: aiEnabled(env) && !!a.require_similar,
      createdAt: a.created_at, status: assignmentStatus(a), submitted: a.submitted, inProgress: a.in_progress,
      avgScore: a.avg_score == null ? null : Math.round(a.avg_score * 10) / 10
    }))
  };
}

function parseAssignmentInput(b, partial = false) {
  const out = {};
  if (!partial || 'title' in b) {
    out.title = cleanText(b.title, 60);
    if (!out.title) fail(400, '請填寫派卷名稱。');
  }
  if (!partial || 'modes' in b) {
    const modes = Array.isArray(b.modes) ? MODES.filter(x => b.modes.includes(x)) : [];
    if (!modes.length) fail(400, '至少要勾選一種作答模式。');
    out.modes = modes.join(',');
  }
  for (const k of ['opensAt', 'closesAt']) {
    if (!partial || k in b) {
      const v = b[k];
      if (v == null || v === '') out[k] = null;
      else if (Number.isNaN(Date.parse(v))) fail(400, '時間格式不正確。');
      else out[k] = new Date(v).toISOString();
    }
  }
  if (out.opensAt && out.closesAt && out.opensAt >= out.closesAt) fail(400, '截止時間要晚於開放時間。');
  if ('isOpen' in b) out.isOpen = b.isOpen ? 1 : 0;
  if ('requireSimilar' in b) out.requireSimilar = b.requireSimilar ? 1 : 0;
  return out;
}

// 未指定 API 截止時間時，自開放起提供 24 小時。
function defaultClosingTime(opensAt) {
  const start = typeof opensAt === 'string' ? Date.parse(opensAt) : NaN;
  return new Date((Number.isFinite(start) ? start : Date.now()) + 86400000).toISOString();
}

async function createAssignment(env, b) {
  const quiz = await env.DB.prepare('SELECT id FROM quizzes WHERE id = ?').bind(String(b.quizId || '')).first();
  if (!quiz) fail(400, '請選擇試卷。');
  // 沒給時間：開放＝現在、截止＝開放後 24 小時；明確給 null 才是不限
  const v = parseAssignmentInput({
    ...b,
    opensAt: b.opensAt === undefined ? nowIso() : b.opensAt,
    closesAt: b.closesAt === undefined ? defaultClosingTime(b.opensAt) : b.closesAt
  });
  for (let i = 0; i < 10; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    const code = Array.from(bytes, x => CODE_CHARS[x % CODE_CHARS.length]).join('');
    const res = await env.DB.prepare(
      'INSERT OR IGNORE INTO assignments (code, quiz_id, title, modes, opens_at, closes_at, is_open, require_similar, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)'
    ).bind(code, quiz.id, v.title, v.modes, v.opensAt, v.closesAt, (aiEnabled(env) && v.requireSimilar) ? 1 : 0, nowIso()).run();
    if (res.meta.changes) return { code };
  }
  fail(500, '無法產生派卷代碼，請再試一次。');
}

async function updateAssignment(env, code, b) {
  const a = await getAssignment(env, code);
  const v = parseAssignmentInput(b, true);
  const merged = {
    title: v.title ?? a.title, modes: v.modes ?? a.modes,
    opens_at: 'opensAt' in v ? v.opensAt : a.opens_at,
    closes_at: 'closesAt' in v ? v.closesAt : a.closes_at,
    is_open: 'isOpen' in v ? v.isOpen : a.is_open,
    require_similar: aiEnabled(env) ? (v.requireSimilar ?? a.require_similar) : 0
  };
  if (merged.opens_at && merged.closes_at && merged.opens_at >= merged.closes_at) fail(400, '截止時間要晚於開放時間。');
  await env.DB.prepare('UPDATE assignments SET title = ?, modes = ?, opens_at = ?, closes_at = ?, is_open = ?, require_similar = ? WHERE code = ?')
    .bind(merged.title, merged.modes, merged.opens_at, merged.closes_at, merged.is_open, merged.require_similar, code).run();
  return { ok: true };
}

async function deleteAssignment(env, code) {
  await getAssignment(env, code);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM ai_explain_logs WHERE assignment_code = ?').bind(code),
    env.DB.prepare('DELETE FROM ai_similar_attempts WHERE attempt_id IN (SELECT id FROM attempts WHERE assignment_code = ?)').bind(code),
    env.DB.prepare('DELETE FROM answers WHERE attempt_id IN (SELECT id FROM attempts WHERE assignment_code = ?)').bind(code),
    env.DB.prepare('DELETE FROM attempts WHERE assignment_code = ?').bind(code),
    env.DB.prepare('DELETE FROM assignments WHERE code = ?').bind(code)
  ]);
  return { ok: true };
}

async function getReport(env, code) {
  const a = await getAssignment(env, code);
  const quiz = await env.DB.prepare('SELECT title FROM quizzes WHERE id = ?').bind(a.quiz_id).first();
  const qs = await getQuestions(env, a.quiz_id);
  const { results: attempts } = await env.DB.prepare(
    'SELECT * FROM attempts WHERE assignment_code = ? ORDER BY class_name, seat, attempt_no'
  ).bind(code).all();
  const { results: ans } = await env.DB.prepare(
    'SELECT n.attempt_id, n.qid, n.choice FROM answers n JOIN attempts t ON t.id = n.attempt_id WHERE t.assignment_code = ?'
  ).bind(code).all();
  const { results: aiStats } = await env.DB.prepare(
    'SELECT qid, COUNT(*) AS users, SUM(clicks) AS clicks FROM ai_explain_logs WHERE assignment_code = ? AND is_remedial = 0 GROUP BY qid'
  ).bind(code).all();
  const aiByQid = new Map(aiStats.map(r => [r.qid, { users: r.users || 0, clicks: r.clicks || 0 }]));
  const { results: simRows } = await env.DB.prepare(
    'SELECT s.attempt_id, s.qid, s.variant, s.is_correct FROM ai_similar_attempts s JOIN attempts t ON t.id = s.attempt_id WHERE t.assignment_code = ? ORDER BY s.variant'
  ).bind(code).all();
  const simByAttempt = new Map();
  for (const r of simRows) {
    if (!simByAttempt.has(r.attempt_id)) simByAttempt.set(r.attempt_id, {});
    const cur = simByAttempt.get(r.attempt_id);
    if (!cur[r.qid]) cur[r.qid] = { done: true, correct: !!r.is_correct, count: 1 };
    else cur[r.qid].count++;
  }
  const byAttempt = new Map();
  for (const r of ans) {
    if (!byAttempt.has(r.attempt_id)) byAttempt.set(r.attempt_id, {});
    byAttempt.get(r.attempt_id)[r.qid] = r.choice;
  }
  return {
    assignment: {
      code: a.code, title: a.title, quizId: a.quiz_id, quizTitle: quiz?.title || '', modes: a.modes.split(','),
      opensAt: a.opens_at, closesAt: a.closes_at, isOpen: !!a.is_open, status: assignmentStatus(a),
      bonusQids: [...parseBonusQids(a)], requireSimilar: aiEnabled(env) && !!a.require_similar, createdAt: a.created_at
    },
    questions: qs.map(q => {
      const ai = aiByQid.get(q.qid) || { users: 0, clicks: 0 };
      return { ...publicQuestion(q), answer: q.answer, explanation: q.explanation, aiUsers: ai.users, aiClicks: ai.clicks };
    }),
    attempts: attempts.map(t => ({
      id: t.id, className: t.class_name, seat: t.seat, name: t.student_name, mode: t.mode,
      attemptNo: t.attempt_no, startedAt: t.started_at, submittedAt: t.submitted_at,
      score: t.score, correctCount: t.correct_count, answers: byAttempt.get(t.id) || {},
      similarDone: simByAttempt.get(t.id) || {}
    }))
  };
}

async function toggleAssignmentBonus(env, code, b) {
  const a = await getAssignment(env, code);
  const qs = await getQuestions(env, a.quiz_id);
  const qid = Number.parseInt(b.qid, 10);
  if (!qs.some(q => q.qid === qid)) fail(400, '題號不正確。');

  if (typeof b.bonus !== 'boolean') fail(400, '請指定是否送分。');
  const change = b.bonus
    ? env.DB.prepare(`UPDATE assignments SET bonus_qids = CASE WHEN bonus_qids = '' THEN ? ELSE bonus_qids || ',' || ? END
        WHERE code = ? AND instr(',' || bonus_qids || ',', ?) = 0`).bind(String(qid), String(qid), code, ',' + qid + ',')
    : env.DB.prepare("UPDATE assignments SET bonus_qids = trim(replace(',' || bonus_qids || ',', ?, ','), ',') WHERE code = ?")
        .bind(',' + qid + ',', code);
  const [, updated, , snapshot] = await env.DB.batch([
    change,
    env.DB.prepare(`UPDATE attempts SET correct_count = ${correctCountSql}
      WHERE assignment_code = ? AND submitted_at IS NOT NULL`).bind(code),
    env.DB.prepare(`UPDATE attempts SET score = ${scoreSql}
      WHERE assignment_code = ? AND submitted_at IS NOT NULL`).bind(code),
    env.DB.prepare('SELECT bonus_qids FROM assignments WHERE code = ?').bind(code)
  ]);
  return { ok: true, bonusQids: [...parseBonusQids(snapshot.results[0])], updatedAttempts: updated.meta.changes };
}
