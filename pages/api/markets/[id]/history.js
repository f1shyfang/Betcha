import { getUserFromRequest } from '../../../../lib/auth';
import { applyCors } from '../../../../server/cors';
import { query } from '../../../../server/db';
import { getMarketHistory } from '../../../../server/exchange/marketHistory';
import { loadMarketWithMembership } from '../../../../server/queries/marketAccess';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const user = await getUserFromRequest(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'method not allowed' });
  }

  const marketId = req.query.id;

  try {
    const memberStatus = await loadMarketWithMembership(marketId, user.id);
    if (memberStatus.notFound) return res.status(404).json({ error: 'market not found' });
    if (memberStatus.forbidden) return res.status(403).json({ error: 'forbidden' });

    const history = await getMarketHistory(req.query.id, query);
    return res.status(200).json(history);
  } catch (err) {
    console.error('market history error', err);
    return res.status(500).json({ error: 'internal server error' });
  }
}
