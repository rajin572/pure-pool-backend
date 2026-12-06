import { queryPage } from '../../utils/pagination.js';

export const list = async (model, filter, context, sort = '-createdAt') => {
  const { page, limit } = queryPage(context);
  const [data, total] = await Promise.all([
    model
      .find(filter)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    model.countDocuments(filter),
  ]);
  return { data: data, meta: { page, limit, total } };
};
