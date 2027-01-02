/**
 * BotSession — persisted Telegraf session (one document per
 * `${telegramId}:${chatId}` session key).
 *
 * The session payload is stored as a JSON string, not a Mixed subdocument:
 * wizard state keys are arbitrary, and MongoDB/Mongoose mangle keys
 * containing '.' or starting with '$' inside subdocuments. JSON round-trip
 * also guarantees the in-memory shape after a restart matches what was
 * saved (Dates/ObjectIds in session state become strings — session state
 * must stay plain JSON data).
 *
 * `expiresAt` carries a TTL index so idle sessions are reaped by MongoDB
 * itself instead of accumulating forever (the old in-memory store never
 * evicted anything).
 */
const mongoose = require('mongoose');

const botSessionSchema = new mongoose.Schema({
  _id: { type: String, required: true }, // Telegraf session key
  dataJson: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true, versionKey: false });

botSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.BotSession
  || mongoose.model('BotSession', botSessionSchema);
