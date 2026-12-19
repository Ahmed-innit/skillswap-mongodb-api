// SkillSwap MongoDB REST API — the bridge that connects the APEX frontend to MongoDB.
// APEX reads this API through a REST Data Source (Web Source Module);
// Oracle remains the system of record, MongoDB serves the converted documents.
// Run:  npm install && npm start   (set MONGODB_URI in .env — see .env.example)
require('dotenv').config();
const express = require('express');
const { MongoClient } = require('mongodb');

const app = express();
app.use(express.json());
const client = new MongoClient(process.env.MONGODB_URI);
let db;

// Lazy cached connection: works both as a long-running server (local/Render)
// and as a Vercel serverless function (connects on first request, reuses after).
let connecting;
async function ensureDb() {
  if (db) return db;
  if (!connecting) connecting = client.connect().then(() => { db = client.db('skillswap'); return db; });
  return connecting;
}
app.use((req, res, next) => { ensureDb().then(() => next()).catch(next); });
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(500).json({ error: e.message }));

// ---- READ endpoints (APEX MongoDB View page consumes these) ----
app.get('/api/workers', wrap(async (req, res) => {
  const docs = await db.collection('users')
    .find({ userType: 'WORKER' },
          { projection: { fullName: 1, email: 1, city: 1, 'workerProfile.avgRating': 1, 'workerProfile.skills': 1 } })
    .sort({ 'workerProfile.avgRating': -1 }).toArray();
  res.json({ items: docs });
}));

app.get('/api/tasks', wrap(async (req, res) => {
  const filter = {};
  if (req.query.status) filter.taskStatus = req.query.status;
  if (req.query.category) filter['category.categoryName'] = req.query.category;
  res.json({ items: await db.collection('tasks').find(filter).sort({ _id: -1 }).toArray() });
}));

app.get('/api/reports/category-spend', wrap(async (req, res) => {
  const rows = await db.collection('tasks').aggregate([
    { $group: { _id: '$category.categoryName', totalPayments: { $sum: 1 },
                totalAmountSpent: { $sum: '$payment.amount' } } },
    { $project: { _id: 0, categoryName: '$_id', totalPayments: 1, totalAmountSpent: 1 } },
    { $sort: { totalAmountSpent: -1 } }
  ]).toArray();
  res.json({ items: rows });
}));

// ---- CRUD endpoints (frontend operations against MongoDB) ----
app.post('/api/tasks', wrap(async (req, res) => {
  const { title, description, budget, clientId, categoryId, categoryName, clientName, city } = req.body;
  const last = await db.collection('tasks').find().sort({ _id: -1 }).limit(1).toArray();
  const id = (last[0]?._id || 0) + 1;
  const fee = Math.round(budget * 0.10 * 100) / 100;
  const doc = { _id: id, title, description, budget, deadline: req.body.deadline || null,
    taskStatus: 'OPEN',
    client: { clientId, clientName, city },
    category: { categoryId, categoryName },
    bids: [], reviews: [], disputes: [],
    payment: { paymentId: id, payerId: clientId, payeeId: null, payeeName: null,
               amount: budget, platformFee: fee, workerGets: budget - fee,
               payStatus: 'ESCROWED', method: 'WALLET' } };
  await db.collection('tasks').insertOne(doc);
  res.status(201).json(doc);
}));

app.patch('/api/tasks/:id/status', wrap(async (req, res) => {
  const id = Number(req.params.id);
  const set = { taskStatus: req.body.taskStatus };
  if (req.body.taskStatus === 'DONE') set['payment.payStatus'] = 'RELEASED';
  if (req.body.taskStatus === 'CANCELLED') set['payment.payStatus'] = 'REFUNDED';
  const r = await db.collection('tasks').updateOne({ _id: id }, { $set: set });
  res.json({ matched: r.matchedCount, modified: r.modifiedCount });
}));

app.delete('/api/tasks/:id', wrap(async (req, res) => {
  const r = await db.collection('tasks').deleteOne({ _id: Number(req.params.id) });
  res.json({ deleted: r.deletedCount });
}));

// Register user with frontend disjoint rule: exactly one profile is written.
app.post('/api/users', wrap(async (req, res) => {
  const { fullName, email, phone, city, userType, companyName, billingAddress, portfolioUrl, skills } = req.body;
  if (!['CLIENT', 'WORKER'].includes(userType))
    return res.status(400).json({ error: 'userType must be CLIENT or WORKER (disjoint)' });
  const last = await db.collection('users').find().sort({ _id: -1 }).limit(1).toArray();
  const doc = { _id: (last[0]?._id || 0) + 1, fullName, email, phone, city, isActive: true, userType };
  if (userType === 'CLIENT') doc.clientProfile = { companyName: companyName || null, billingAddress: billingAddress || null };
  else doc.workerProfile = { portfolioUrl: portfolioUrl || null, avgRating: 0, skills: skills || [] };
  await db.collection('users').insertOne(doc);
  res.status(201).json(doc);
}));

if (require.main === module) {
  ensureDb().then(() => app.listen(process.env.PORT || 3000, () =>
    console.log('SkillSwap MongoDB API on port', process.env.PORT || 3000)));
}
module.exports = app;
