// Only internal SQL expressions are interpolated. The first successful collection
// of each course/source is the baseline. A repeated sync matches no transition.
const activitySource =
  "CASE NEW.type WHEN 'assignment' THEN 'assignments' WHEN 'quiz' THEN 'quizzes' END";
const gradeCourse = '(SELECT course_id FROM activities WHERE id=NEW.activity_id)';
const gradeName = 'coalesce(NEW.name,(SELECT name FROM activities WHERE id=NEW.activity_id))';
const discussionCourse =
  "(SELECT course_id FROM forums WHERE id=NEW.forum_id AND type='news' AND removed_at IS NULL)";

function trigger(
  table: 'activities' | 'grades' | 'materials' | 'discussions',
  operation: 'INSERT' | 'UPDATE',
  type: string,
  condition: string,
  message: string,
) {
  const course =
    table === 'grades' ? gradeCourse : table === 'discussions' ? discussionCourse : 'NEW.course_id';
  const source = table === 'activities' ? activitySource : "'" + table + "'";
  const title = table === 'grades' ? gradeName : table === 'discussions' ? 'NEW.title' : 'NEW.name';
  return `
 CREATE TRIGGER notify_${type}_${operation} AFTER ${operation} ON ${table}
 WHEN (${condition}) AND EXISTS (
 SELECT 1 FROM sync_status WHERE course_id=${course} AND source=${source} AND last_success IS NOT NULL
 )
 BEGIN
 INSERT INTO notifications(course_id,event_key,type,title,message,created_at)
 VALUES(${course},'local:${type}:'||NEW.id||':'||lower(hex(randomblob(16))),
 '${type}',${title},${message},strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 END;`;
}
const active = 'NEW.removed_at IS NULL';
const stillActive = active + ' AND OLD.removed_at IS NULL';
const before = 'coalesce(OLD.extension_date,OLD.due_date)';
const after = 'coalesce(NEW.extension_date,NEW.due_date)';
const grade = "'Nota publicada · '||NEW.grade||coalesce(' / '||NEW.max_grade,'')";

export const migrateV6 = [
  trigger('activities', 'INSERT', 'activity_added', active, "'Nova atividade'"),
  trigger(
    'activities',
    'UPDATE',
    'activity_removed',
    'OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL',
    "'Atividade deixou de estar disponível'",
  ),
  trigger(
    'activities',
    'UPDATE',
    'activity_restored',
    active + ' AND OLD.removed_at IS NOT NULL',
    "'Atividade novamente disponível'",
  ),
  trigger(
    'activities',
    'UPDATE',
    'deadline_changed',
    `${stillActive} AND ${before} IS NOT ${after}`,
    `'Prazo alterado · '||coalesce(${before},'sem prazo')||' → '||coalesce(${after},'sem prazo')`,
  ),
  trigger('grades', 'INSERT', 'grade_published', active + ' AND NEW.grade IS NOT NULL', grade),
  trigger(
    'grades',
    'UPDATE',
    'grade_published',
    active + ' AND NEW.grade IS NOT NULL AND (OLD.grade IS NULL OR OLD.removed_at IS NOT NULL)',
    grade,
  ),
  trigger(
    'grades',
    'UPDATE',
    'grade_updated',
    stillActive +
      ' AND NEW.grade IS NOT NULL AND OLD.grade IS NOT NULL AND (NEW.grade IS NOT OLD.grade OR NEW.max_grade IS NOT OLD.max_grade)',
    "'Nota alterada · '||OLD.grade||coalesce(' / '||OLD.max_grade,'')||' → '||NEW.grade||coalesce(' / '||NEW.max_grade,'')",
  ),
  trigger('materials', 'INSERT', 'material_added', active, "'Novo material'"),
  trigger(
    'materials',
    'UPDATE',
    'material_updated',
    stillActive +
      ' AND (NEW.file_size IS NOT OLD.file_size OR (NEW.modified_at IS NOT OLD.modified_at AND (OLD.modified_at IS NOT NULL OR OLD.downloaded_modified IS NOT unixepoch(NEW.modified_at))))',
    "'Material atualizado'",
  ),
  trigger(
    'discussions',
    'INSERT',
    'announcement_added',
    active,
    "'Novo aviso · '||substr(coalesce(NEW.content,''),1,160)",
  ),
  'CREATE INDEX notifications_unread ON notifications(id) WHERE read_at IS NULL;',
  'PRAGMA user_version=7;',
].join('\n');
