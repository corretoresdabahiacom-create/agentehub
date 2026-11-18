-- Fase 6 (administração): denúncias de agentes e feature flags com efeito real.
CREATE TABLE `agent_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`agent_id` text NOT NULL,
	`reporter_user_id` text,
	`reason` text NOT NULL,
	`details` text,
	`status` text DEFAULT 'open' NOT NULL,
	`resolution` text,
	`resolved_by` text,
	`resolved_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`reporter_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`resolved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_reports_reason_ck" CHECK(reason IN ('spam', 'malicious', 'misleading', 'copyright', 'other')),
	CONSTRAINT "agent_reports_status_ck" CHECK(status IN ('open', 'dismissed', 'actioned'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_reports_agent_reporter_uq` ON `agent_reports` (`agent_id`,`reporter_user_id`);--> statement-breakpoint
CREATE INDEX `agent_reports_status_idx` ON `agent_reports` (`status`,`created_at`);--> statement-breakpoint
INSERT OR IGNORE INTO `feature_flags` (`key`, `enabled`, `description`) VALUES
  ('executions_enabled', 1, 'Chave geral: desligada, nenhuma execução nova é aceita (manutenção/incidente).'),
  ('public_publishing_open', 1, 'Permite publicar agentes no marketplace público.');
