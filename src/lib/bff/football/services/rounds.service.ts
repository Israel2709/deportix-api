import { listRoundsBySeason } from '@/lib/firebase/repositories/rounds.repository';
import type { RoundsQuery } from '../query-params';
import { requireLeagueExternalId, requireSeasonRef } from '../query-params';
import { resolveSoccerLeague, resolveSoccerSeason } from './leagues.service';

export async function fetchFootballRounds(query: RoundsQuery): Promise<string[]> {
  const leagueExternalId = requireLeagueExternalId(query.leagueExternalId);
  const league = await resolveSoccerLeague(leagueExternalId);
  if (!league) return [];

  let seasonRef =
    query.seasonRef ??
    (query.seasonYear != null ? String(query.seasonYear) : undefined);
  if (!seasonRef && query.current) {
    const current = await resolveSoccerSeason(league.id);
    seasonRef = current?.id;
  }
  const resolvedSeasonRef = requireSeasonRef(seasonRef);

  const season = await resolveSoccerSeason(league.id, resolvedSeasonRef);
  if (!season) return [];

  const rounds = await listRoundsBySeason(league.id, season.id);
  return rounds.map((round) => round.name);
}
