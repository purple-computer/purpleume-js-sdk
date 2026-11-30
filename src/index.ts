/**
 * `@purpleume/rtc`: the implementation, exported under the names and types
 * of the public contract in `api.ts`.
 *
 * The classes are exported through the contract's declarations (which have
 * private constructors), so customer code cannot construct them or reach
 * internal members, and the published `.d.ts` is `api.ts` itself.
 */
import type * as api from './api.js';
import { PurpleumeErrorImpl } from './errors.js';
import { LocalParticipantImpl, ParticipantImpl, RemoteParticipantImpl } from './participant.js';
import { RoomImpl } from './room.js';
import { listRegions as listRegionsImpl, measureRtt as measureRttImpl } from './rtt.js';
import { LocalTrackPublicationImpl, RemoteTrackPublicationImpl, TrackImpl, TrackPublicationImpl } from './track.js';

export type * from './api.js';

// Compile-time proof that the implementation satisfies the contract.
type Assert<T extends true> = T;
type Fits<Impl, Contract> = [Impl] extends [Contract] ? true : false;
export type ContractChecks = [
  Assert<Fits<PurpleumeErrorImpl, api.PurpleumeError>>,
  Assert<Fits<TrackImpl, api.Track>>,
  Assert<Fits<TrackPublicationImpl, api.TrackPublication>>,
  Assert<Fits<LocalTrackPublicationImpl, api.LocalTrackPublication>>,
  Assert<Fits<RemoteTrackPublicationImpl, api.RemoteTrackPublication>>,
  Assert<Fits<ParticipantImpl, api.Participant>>,
  Assert<Fits<RemoteParticipantImpl, api.RemoteParticipant>>,
  Assert<Fits<LocalParticipantImpl, api.LocalParticipant>>,
  Assert<Fits<RoomImpl, api.Room>>,
  Assert<Fits<typeof RoomImpl.connect, typeof api.Room.connect>>,
  Assert<Fits<typeof listRegionsImpl, typeof api.listRegions>>,
  Assert<Fits<typeof measureRttImpl, typeof api.measureRtt>>,
];

export const PurpleumeError = PurpleumeErrorImpl as unknown as typeof api.PurpleumeError;
export type PurpleumeError = api.PurpleumeError;

export const Track = TrackImpl as unknown as typeof api.Track;
export type Track = api.Track;

export const TrackPublication = TrackPublicationImpl as unknown as typeof api.TrackPublication;
export type TrackPublication = api.TrackPublication;

export const LocalTrackPublication = LocalTrackPublicationImpl as unknown as typeof api.LocalTrackPublication;
export type LocalTrackPublication = api.LocalTrackPublication;

export const RemoteTrackPublication = RemoteTrackPublicationImpl as unknown as typeof api.RemoteTrackPublication;
export type RemoteTrackPublication = api.RemoteTrackPublication;

export const Participant = ParticipantImpl as unknown as typeof api.Participant;
export type Participant = api.Participant;

export const RemoteParticipant = RemoteParticipantImpl as unknown as typeof api.RemoteParticipant;
export type RemoteParticipant = api.RemoteParticipant;

export const LocalParticipant = LocalParticipantImpl as unknown as typeof api.LocalParticipant;
export type LocalParticipant = api.LocalParticipant;

export const Room = RoomImpl as unknown as typeof api.Room;
export type Room = api.Room;

export const listRegions: typeof api.listRegions = listRegionsImpl;
export const measureRtt: typeof api.measureRtt = measureRttImpl;
