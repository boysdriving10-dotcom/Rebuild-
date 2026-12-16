import type { CreateGameInput, Game } from '@/types';

export type GameRow = {
  id: string;
  host_id: string;
  host_username: string;
  court_id: string;
  court_name: string;
  court_latitude: number;
  court_longitude: number;
  court_address: string;
  /** Absent on rows read before the court_unverified column exists. */
  court_unverified?: boolean | null;
  date: string;
  time: string;
  max_players: number;
  current_players: number;
  is_public: boolean;
  status: string;
  created_at?: string;
  updated_at?: string;
  game_players?: { user_id: string }[] | null;
};

/** True only for an explicit boolean true. Missing and false stay verified. */
export function courtUnverifiedFromRow(value: unknown): boolean {
  return value === true;
}

/** Insert payload for public.games. Host id and username come from the session. */
export function gameInsertFromInput(
  input: CreateGameInput,
  host: { id: string; username: string }
) {
  return {
    host_id: host.id,
    host_username: host.username,
    court_id: input.courtId,
    court_name: input.courtName,
    court_latitude: input.courtLatitude,
    court_longitude: input.courtLongitude,
    court_address: input.courtAddress || 'Address unavailable',
    court_unverified: input.courtUnverified === true,
    date: input.date,
    time: input.time,
    max_players: input.maxPlayers,
    current_players: 1,
    is_public: input.isPublic,
    status: 'open' as const,
  };
}

function playerIdsFromRow(row: GameRow): string[] {
  const ids = (row.game_players ?? [])
    .map((player) => player.user_id)
    .filter((id) => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? ids : [row.host_id];
}

/** Map a public.games row to the app Game shape (distance is client-only). */
export function mapGameRowToGame(row: GameRow): Game {
  return {
    id: row.id,
    courtId: row.court_id,
    courtName: row.court_name,
    courtLatitude: Number(row.court_latitude),
    courtLongitude: Number(row.court_longitude),
    courtAddress: row.court_address || 'Address unavailable',
    courtUnverified: courtUnverifiedFromRow(row.court_unverified),
    distance: 'Nearby',
    time: row.time,
    date: row.date,
    currentPlayers: row.current_players,
    maxPlayers: row.max_players,
    isPublic: row.is_public,
    hostId: row.host_id,
    hostUsername: row.host_username,
    status: row.status,
    playerIds: playerIdsFromRow(row),
  };
}
