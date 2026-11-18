import { z } from 'zod';
import type { AgentSummary } from './marketplace';

export const HANDLE_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
export const RESERVED_HANDLES = ['admin', 'api', 'agents', 'app', 'p', 'root', 'support', 'www'];
export const REFERRAL_CODE_RE = /^[A-Z2-9]{8}$/;

export const profileSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(80).optional(),
  bio: z.string().trim().max(280).nullable().optional(),
  handle: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HANDLE_RE)
    .refine((h) => !RESERVED_HANDLES.includes(h))
    .nullable()
    .optional(),
  public: z.boolean().optional(),
});
export type ProfileInput = z.input<typeof profileSchema>;

export const fromTemplateSchema = z.strictObject({
  slug: z.string().min(1).max(100),
  workspaceId: z.string().min(1).max(64),
});

export interface ProfileView {
  handle: string | null;
  displayName: string | null;
  bio: string | null;
  public: boolean;
}
export interface CreatorProfile {
  handle: string;
  displayName: string;
  bio: string | null;
  agents: AgentSummary[];
}
export interface ReferralView {
  code: string;
  /** Caminho do link de indicação. */
  path: string;
  /** Contas criadas pelo link. */
  signups: number;
  /** Indicados que já concluíram ao menos uma execução real. Não há créditos nem recompensas. */
  converted: number;
}
export const SEO_LOCALES = ['en', 'pt'] as const;

export const REPORT_REASONS = ['spam', 'malicious', 'misleading', 'copyright', 'other'] as const;
export const reportSchema = z.strictObject({
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(500).optional(),
});
export type ReportInput = z.input<typeof reportSchema>;
