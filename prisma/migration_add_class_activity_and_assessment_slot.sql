-- Migration: Scope educational_activities by class_id and link daily_assessments to sub_theme_activities

-- 1. Add class_id to educational_activities
ALTER TABLE educational_activities
  ADD COLUMN IF NOT EXISTS class_id BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'educational_activities_class_id_fkey'
  ) THEN
    ALTER TABLE educational_activities
      ADD CONSTRAINT educational_activities_class_id_fkey
      FOREIGN KEY (class_id) REFERENCES classes(class_id)
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_activities_class ON educational_activities(class_id);

-- 1b. Backfill class_id for educational_activities used by exactly 1 class in sub_theme_activities
UPDATE educational_activities ea
SET class_id = single_usage.class_id
FROM (
  SELECT sta.activity_id, MIN(sta.class_id) AS class_id
  FROM sub_theme_activities sta
  GROUP BY sta.activity_id
  HAVING COUNT(DISTINCT sta.class_id) = 1
) single_usage
WHERE ea.activity_id = single_usage.activity_id
  AND ea.class_id IS NULL;

-- 1c. Backfill class_id for remaining unscheduled educational_activities whose creator currently teaches exactly 1 class
UPDATE educational_activities ea
SET class_id = single_teacher_class.class_id
FROM (
  SELECT t.account_id, MIN(tc.class_id) AS class_id
  FROM teachers t
  JOIN teacher_classes tc
    ON tc.teacher_id = t.teacher_id
    AND tc.left_at IS NULL
  WHERE t.account_id IS NOT NULL
  GROUP BY t.account_id
  HAVING COUNT(DISTINCT tc.class_id) = 1
) single_teacher_class
WHERE ea.created_by = single_teacher_class.account_id
  AND ea.class_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM sub_theme_activities sta WHERE sta.activity_id = ea.activity_id
  );

-- 2. Add sub_theme_activity_id to daily_assessments
ALTER TABLE daily_assessments
  ADD COLUMN IF NOT EXISTS sub_theme_activity_id BIGINT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'daily_assessments_sub_theme_activity_id_fkey'
  ) THEN
    ALTER TABLE daily_assessments
      ADD CONSTRAINT daily_assessments_sub_theme_activity_id_fkey
      FOREIGN KEY (sub_theme_activity_id) REFERENCES sub_theme_activities(id)
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_daily_assessments_sub_theme_activity
  ON daily_assessments(sub_theme_activity_id);

-- 3. Backfill sub_theme_activity_id for existing daily_assessments where a matching scheduled slot exists
UPDATE daily_assessments da
SET sub_theme_activity_id = matched.slot_id
FROM (
  SELECT DISTINCT ON (da_inner.daily_assessment_id)
    da_inner.daily_assessment_id,
    sta.id AS slot_id
  FROM daily_assessments da_inner
  JOIN student_enrollments se
    ON se.student_id = da_inner.student_id
    AND (se.left_at IS NULL OR se.left_at >= da_inner.assessment_date)
  JOIN sub_theme_activities sta
    ON sta.class_id = se.class_id
    AND sta.activity_id = da_inner.activity_id
    AND sta.scheduled_date = da_inner.assessment_date
  WHERE da_inner.sub_theme_activity_id IS NULL
  ORDER BY da_inner.daily_assessment_id, se.enrolled_at DESC, sta.id ASC
) matched
WHERE da.daily_assessment_id = matched.daily_assessment_id
  AND da.sub_theme_activity_id IS NULL;

-- 4. Replace unique constraint uq_student_activity_date with uq_student_sub_theme_activity
ALTER TABLE daily_assessments
  DROP CONSTRAINT IF EXISTS uq_student_activity_date;

DROP INDEX IF EXISTS uq_student_activity_date;

CREATE UNIQUE INDEX IF NOT EXISTS uq_student_sub_theme_activity
  ON daily_assessments(student_id, sub_theme_activity_id);
