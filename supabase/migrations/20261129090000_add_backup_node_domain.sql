ALTER TABLE public.admin_config
ADD COLUMN IF NOT EXISTS backup_node_domain text NOT NULL DEFAULT '';

COMMENT ON COLUMN public.admin_config.backup_node_domain IS
  'Optional alternate server hostname used to generate a duplicate backup subscription node.';

