import { env } from '../../config/env.js';
import { AppError } from '../../errors/app-error.js';
import Stripe from 'stripe';

export const stripe = () => {
  if (!env.stripeSecret) throw new AppError(503, 'Stripe not configured');
  return new Stripe(env.stripeSecret);
};
