export type CalendarComponent = "event" | "task";

export interface CalDavCredentials {
    object:
        | {
              type: "credentials";
              url: string;
              username: string;
              password: string;
          }
        | {
              type: "credentials";
              url: string;
              token: string;
          };
}

export interface CalendarDescription {
    id: string;
    type: "calendar";
    name: string;
    color?: string;
    components: CalendarComponent[];
}

export interface RecurrenceInput {
    frequency: "daily" | "weekly" | "monthly" | "yearly";
    interval?: number;
    count?: number;
    until?: string;
    byDay?: string[];
    byMonthDay?: number[];
    weekStart?: "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
}

export interface PersonInput {
    email: string;
    name?: string;
    role?: "chair" | "required" | "optional" | "non-participant";
    status?:
        | "needs-action"
        | "accepted"
        | "declined"
        | "tentative"
        | "delegated";
    rsvp?: boolean;
}

export interface ReminderInput {
    trigger: string;
    action?: "display" | "email";
    description?: string;
    recipients?: string[];
}

export interface AttachmentInput {
    url?: string;
    data?: string;
    mediaType?: string;
    filename?: string;
}

export interface CalendarObjectInput {
    id?: string;
    etag?: string;
    type: CalendarComponent;
    uid?: string;
    name: string;
    content?: string;
    location?: string;
    url?: string;
    startTime?: string;
    endTime?: string;
    due?: string;
    allDay?: boolean;
    timeZone?: string;
    status?:
        | "tentative"
        | "confirmed"
        | "needs-action"
        | "in-process"
        | "completed"
        | "cancelled";
    completedTime?: string;
    percentComplete?: number;
    sequence?: number;
    recurrence?: RecurrenceInput;
    organizer?: PersonInput;
    attendees?: PersonInput[];
    reminders?: ReminderInput[];
    attachments?: AttachmentInput[];
    /** Output only: when the item was created (`CREATED`), in UTC. Ignored on input. */
    created?: string;
    /** Output only: when the item last changed (`LAST-MODIFIED`, else `DTSTAMP`), in UTC. Ignored on input. */
    lastModified?: string;
}

export type CalendarOverride = Partial<
    Pick<
        CalendarObjectInput,
        | "startTime"
        | "endTime"
        | "due"
        | "allDay"
        | "timeZone"
        | "name"
        | "content"
        | "location"
        | "status"
    >
> & {
    recurrenceId: string;
    /** Set when `RECURRENCE-ID;RANGE=THISANDFUTURE` applies the override to later occurrences too. */
    range?: "thisandfuture";
};

export interface CalendarItem extends CalendarObjectInput {
    exceptions?: string[];
    recurrenceDates?: string[];
    /** Ends for day/week durations, aligned with recurrenceDates. */
    recurrenceDateEnds?: (string | null)[];
    overrides?: CalendarOverride[];
    id: string;
    uid: string;
    etag?: string;
    updateSupported: boolean;
}

export interface QueryInput {
    type?: CalendarComponent;
    startTime?: string;
    endTime?: string;
}

export interface DeleteInput {
    id: string;
    type: CalendarComponent;
    etag: string;
}

export interface SyncInput {
    pageSize?: number;
    syncToken?: string;
    tokenOnly?: true;
}

export interface CalendarSyncResult {
    items: CalendarItem[];
    removed: string[];
    syncToken: string;
    truncated: boolean;
}
