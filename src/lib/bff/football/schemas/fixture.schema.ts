import { z } from 'zod';
import { nullableString, resourceIdSchema } from './primitives';

/** Team id may be omitted/null so the BO can stage fixtures before assigning sides. */
const optionalTeamIdSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.union([resourceIdSchema, z.null()]).optional(),
);

const fixtureSideSchema = z
  .object({
    id: optionalTeamIdSchema,
    name: nullableString.optional(),
    logo: nullableString.optional(),
  })
  .strict();

export const soccerFixtureCreateSchema = z
  .object({
    fixture: z
      .object({
        date: z.string().min(1),
        venue: z.object({ name: nullableString.optional() }).strict().optional(),
        status: z
          .object({
            short: nullableString.optional(),
            long: nullableString.optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    league: z
      .object({
        id: resourceIdSchema,
        season: z.union([z.number().int(), z.string().min(1)]),
        round: nullableString.optional(),
      })
      .strict(),
    teams: z
      .object({
        home: fixtureSideSchema,
        away: fixtureSideSchema,
      })
      .strict(),
    goals: z
      .object({
        home: z.number().int().nullable().optional(),
        away: z.number().int().nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const homeId = value.teams.home.id ?? null;
    const awayId = value.teams.away.id ?? null;
    if (homeId && awayId && homeId === awayId) {
      ctx.addIssue({
        code: 'custom',
        message: 'home and away teams must be different.',
        path: ['teams', 'away', 'id'],
      });
    }
  });

export type SoccerFixtureCreate = z.infer<typeof soccerFixtureCreateSchema>;
