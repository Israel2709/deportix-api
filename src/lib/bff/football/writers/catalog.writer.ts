import { z } from 'zod';
import { invalidRequestBody, notFound } from '@/lib/api/errors';
import {
  createCatalogCountry,
  deleteCatalogCountry,
  updateCatalogCountry,
} from '@/lib/catalog/countries.service';
import { buildCountryMap, getCountryByKey } from '@/lib/firebase/repositories/countries.repository';
import {
  soccerLeagueCreateSchema,
  soccerSeasonItemSchema,
  type SoccerSeasonItem,
} from '../schemas/league.schema';
import type { OrganizationRef } from '../schemas/organization.schema';
import {
  createLeague,
  deleteLeague,
  getLeague,
  updateLeague,
} from '@/lib/firebase/repositories/leagues.repository';
import {
  findOrganizationByName,
  getOrganization,
} from '@/lib/firebase/repositories/organizations.repository';
import {
  createSeason,
  deleteSeason,
  findSeasonByYear,
  findSeasonInLeague,
  listSeasonsByLeague,
  listSeasonsByLeagueYear,
  updateSeason,
} from '@/lib/firebase/repositories/seasons.repository';
import { mapLeagueToApiSports } from '../mappers/league.mapper';
import { resolveSoccerLeague } from '../services/leagues.service';
import { resolveCatalogLeagueType } from '@/lib/catalog/league-types.service';

const seasonYearSchema = z
  .object({
    year: z.number().int(),
    name: z.string().nullable().optional(),
    start: z.string().nullable().optional(),
    end: z.string().nullable().optional(),
    current: z.boolean().optional(),
  })
  .strict();

const seasonDeleteSchema = z
  .object({
    year: z.number().int().optional(),
    id: z.string().min(1).optional(),
  })
  .strict()
  .refine((value) => value.year != null || Boolean(value.id), {
    message: 'Body must include { year } or { id }.',
  });

async function resolveLeagueOrganizationId(
  ref: OrganizationRef | null | undefined,
  countryId: string | null,
): Promise<string | null | undefined> {
  if (ref === undefined) return undefined;
  if (ref === null) return null;
  if (ref.id) {
    const org = await getOrganization(ref.id);
    if (!org || org.sportSlug !== 'soccer') throw invalidRequestBody('Organization not found.');
    return org.id;
  }
  if (ref.name) {
    if (!countryId) throw invalidRequestBody('Organization name requires a country.');
    const org = await findOrganizationByName(countryId, ref.name, 'soccer');
    if (!org) throw invalidRequestBody('Organization not found.');
    return org.id;
  }
  throw invalidRequestBody('Organization must include id or name.');
}

async function mappedSoccerLeague(leagueId: string) {
  const league = await getLeague(leagueId);
  if (!league || league.sportSlug !== 'soccer') throw notFound('League not found.');

  const countryMap = await buildCountryMap();
  const country = league.dto.country
    ? (countryMap.get(league.dto.country.toLowerCase()) ?? null)
    : null;
  const organization = league.dto.organizationId
    ? await getOrganization(league.dto.organizationId)
    : null;
  const seasons = await listSeasonsByLeague(league.id);
  return mapLeagueToApiSports(league.dto, country, seasons, organization);
}

async function findSeasonForWrite(
  leagueId: string,
  season: { id?: string; year: number },
) {
  if (season.id) {
    const byId = await findSeasonInLeague(leagueId, season.id);
    if (!byId) throw notFound('Season not found.');
    return byId;
  }

  const matches = await listSeasonsByLeagueYear(leagueId, season.year);
  if (matches.length > 1) {
    throw invalidRequestBody(
      'Multiple seasons share this year; send the season id.',
    );
  }
  return matches[0] ?? null;
}

async function unsetOtherCurrentSeasons(leagueId: string, currentSeasonId: string) {
  const allSeasons = await listSeasonsByLeague(leagueId);
  for (const season of allSeasons) {
    if (season.id !== currentSeasonId && season.current) {
      await updateSeason(season.id, { current: false });
    }
  }
}

async function syncSoccerLeagueSeasons(
  leagueId: string,
  seasons: SoccerSeasonItem[],
): Promise<void> {
  const currentItem = seasons.find((season) => season.current) ?? null;

  for (const season of seasons) {
    const existing = season.id
      ? await findSeasonInLeague(leagueId, season.id)
      : await findSeasonByYear(leagueId, season.year);
    const shouldBeCurrent = Boolean(season.current);
    const patch = {
      year: season.year,
      start_date: season.start ?? null,
      end_date: season.end ?? null,
      current: shouldBeCurrent,
      ...(season.name !== undefined ? { name: season.name?.trim() || null } : {}),
      ...(season.coverage !== undefined ? { coverage: season.coverage } : {}),
    };

    if (existing) {
      await updateSeason(existing.id, patch);
    } else {
      await createSeason({
        leagueId,
        year: season.year,
        name: season.name ?? null,
        startDate: season.start ?? null,
        endDate: season.end ?? null,
        current: shouldBeCurrent,
        coverage: season.coverage,
      });
    }
  }

  if (currentItem) {
    const allSeasons = await listSeasonsByLeague(leagueId);
    const currentSeason =
      (currentItem.id
        ? allSeasons.find((season) => season.id === currentItem.id)
        : allSeasons.find((season) => season.year === currentItem.year && season.current)) ??
      null;
    if (currentSeason) await unsetOtherCurrentSeasons(leagueId, currentSeason.id);
  }
}

async function applySoccerSeasonPatch(leagueId: string, season: SoccerSeasonItem): Promise<number> {
  const existing = await findSeasonForWrite(leagueId, season);
  if (!existing) throw notFound('Season not found.');

  await updateSeason(existing.id, {
    year: season.year,
    start_date: season.start ?? null,
    end_date: season.end ?? null,
    current: season.current,
    ...(season.name !== undefined ? { name: season.name?.trim() || null } : {}),
    ...(season.coverage !== undefined ? { coverage: season.coverage } : {}),
  });

  if (season.current) {
    await unsetOtherCurrentSeasons(leagueId, existing.id);
  }

  return season.year;
}

export async function createSoccerCountryEntry(body: unknown) {
  return createCatalogCountry(body);
}

export async function updateSoccerCountryEntry(key: string, body: unknown) {
  return updateCatalogCountry(key, body);
}

export async function deleteSoccerCountryEntry(key: string) {
  await deleteCatalogCountry(key);
}

export async function createSoccerLeagueEntry(body: unknown) {
  const item = soccerLeagueCreateSchema.parse(body);
  let countryId: string | null = null;
  if (item.country.name) {
    const country = await getCountryByKey(item.country.name);
    countryId = country?.id ?? null;
  }

  const leagueType = await resolveCatalogLeagueType(item.league.type);
  const organizationId = await resolveLeagueOrganizationId(item.organization, countryId);

  const league = await createLeague({
    name: item.league.name,
    sportSlug: 'soccer',
    externalId: null,
    type: leagueType,
    logo: item.league.logo ?? null,
    altLogo: null,
    countryId,
    organizationId: organizationId ?? null,
    apiSportsPayload: null,
  });

  for (const season of item.seasons) {
    await createSeason({
      leagueId: league.id,
      year: season.year,
      startDate: season.start ?? null,
      endDate: season.end ?? null,
      current: season.current,
      coverage: season.coverage,
    });
  }

  return mappedSoccerLeague(league.id);
}

export async function updateSoccerLeagueEntry(id: string, body: unknown) {
  const item = soccerLeagueCreateSchema.parse(body);
  const leagueType = await resolveCatalogLeagueType(item.league.type);
  const existing = await getLeague(id);
  if (!existing || existing.sportSlug !== 'soccer') throw notFound('League not found.');

  let countryId: string | null = existing.dto.country
    ? ((await getCountryByKey(existing.dto.country))?.id ?? null)
    : null;
  if (item.country.name) {
    const country = await getCountryByKey(item.country.name);
    countryId = country?.id ?? countryId;
  }
  const organizationId = await resolveLeagueOrganizationId(item.organization, countryId);

  await updateLeague(id, {
    name: item.league.name,
    type: leagueType,
    logo: item.league.logo ?? null,
    alt_logo: null,
    ...(countryId != null ? { country_id: countryId } : {}),
    ...(organizationId !== undefined ? { organization_id: organizationId } : {}),
  });

  await syncSoccerLeagueSeasons(id, item.seasons);

  return mappedSoccerLeague(id);
}

export async function deleteSoccerLeagueEntry(id: string) {
  await deleteLeague(id);
}

export async function createSoccerSeasonYear(body: unknown, leagueExternalId: string) {
  const parsed = seasonYearSchema.safeParse(body);
  if (!parsed.success) throw invalidRequestBody('Body must include { year: number }.');
  const league = await resolveSoccerLeague(leagueExternalId);
  if (!league) throw invalidRequestBody('League not found.');

  const created = await createSeason({
    leagueId: league.id,
    year: parsed.data.year,
    name: parsed.data.name ?? null,
    startDate: parsed.data.start ?? null,
    endDate: parsed.data.end ?? null,
    current: parsed.data.current ?? false,
  });
  if (created.current) await unsetOtherCurrentSeasons(league.id, created.id);
  return parsed.data.year;
}

export async function updateSoccerSeasonYear(body: unknown, leagueExternalId: string) {
  const parsed = soccerSeasonItemSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidRequestBody(
      'Body must include { year, current } and optional id, name, start, end, coverage.',
    );
  }
  const league = await resolveSoccerLeague(leagueExternalId);
  if (!league) throw invalidRequestBody('League not found.');

  return applySoccerSeasonPatch(league.id, parsed.data);
}

export async function deleteSoccerSeasonYear(body: unknown, leagueExternalId: string) {
  const parsed = seasonDeleteSchema.safeParse(body);
  if (!parsed.success) throw invalidRequestBody('Body must include { year: number } or { id }.');
  const league = await resolveSoccerLeague(leagueExternalId);
  if (!league) throw invalidRequestBody('League not found.');

  const season = parsed.data.id
    ? await findSeasonInLeague(league.id, parsed.data.id)
    : parsed.data.year != null
      ? await findSeasonForWrite(league.id, { year: parsed.data.year })
      : null;
  if (season) await deleteSeason(season.id);
}
