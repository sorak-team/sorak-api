-- Rename ThemePlanStatusEnum value 'USED' to 'APPROVED' (PostgreSQL 10+)
ALTER TYPE theme_plan_status_enum RENAME VALUE 'USED' TO 'APPROVED';
