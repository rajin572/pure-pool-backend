export const queryPage = ({ query }) => ({
  page: Math.min(100000, Math.max(1, Math.floor(Number(query.page)) || 1)),
  limit: Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 20)),
});
