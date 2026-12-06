import mongoose from 'mongoose';
const { Schema, model } = mongoose;
const O = Schema.Types.ObjectId;
const opts = { timestamps: true, versionKey: false };
const ref = (name, required = false) => ({ type: O, ref: name, required });
const str = (required = false) => ({ type: String, trim: true, required });
const state = (values, def) => ({ type: String, enum: values, default: def });
const money = { type: Number, min: 0, default: 0 };
const snap = { type: Schema.Types.Mixed, default: {} };
const create = (name, fields, indexes = []) => {
  const s = new Schema(fields, opts);
  for (const [keys, options] of indexes) s.index(keys, options);
  return model(name, s);
};

export { Schema, O, ref, str, state, money, snap, create };
