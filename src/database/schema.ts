// SQLite STRICT: UTC dates are ISO 8601 text. Flags are constrained integers.
export const schema = `
CREATE TABLE courses (
 id INTEGER PRIMARY KEY,
 fullname TEXT NOT NULL,
 shortname TEXT NOT NULL,
 academic_year TEXT,
 semester INTEGER,
 is_favorite INTEGER NOT NULL DEFAULT 0 CHECK(is_favorite IN (0,1)),
 is_ignored INTEGER NOT NULL DEFAULT 0 CHECK(is_ignored IN (0,1)),
 removed_at TEXT
) STRICT;

CREATE TABLE assignments (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 name TEXT NOT NULL,
 description TEXT,
 opens_at TEXT,
 due_date TEXT,
 cutoff_date TEXT,
 extension_date TEXT,
 submission_status TEXT CHECK(submission_status IN ('entregue','rascunho','por_entregar','desconhecido')),
 submitted_at TEXT,
 removed_at TEXT,
 UNIQUE(course_id,id)
) STRICT;

CREATE TABLE quizzes (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 name TEXT NOT NULL,
 opens_at TEXT,
 closes_at TEXT,
 attempts_count INTEGER CHECK(attempts_count>=0),
 status TEXT,
 removed_at TEXT,
 UNIQUE(course_id,id)
) STRICT;

CREATE TABLE grades (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 assignment_id INTEGER,
 quiz_id INTEGER,
 name TEXT NOT NULL,
 grade REAL,
 max_grade REAL,
 weight REAL,
 graded_at TEXT,
 removed_at TEXT,
 FOREIGN KEY(course_id,assignment_id) REFERENCES assignments(course_id,id),
 FOREIGN KEY(course_id,quiz_id) REFERENCES quizzes(course_id,id),
 CHECK(assignment_id IS NULL OR quiz_id IS NULL)
) STRICT;

CREATE TABLE materials (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 file_key TEXT NOT NULL UNIQUE,
 name TEXT NOT NULL,
 section TEXT,
 file_type TEXT,
 file_size INTEGER,
 local_path TEXT,
 sha256 TEXT,
 modified_at TEXT,
 removed_at TEXT
) STRICT;

CREATE TABLE forums (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 name TEXT NOT NULL,
 type TEXT NOT NULL,
 removed_at TEXT
) STRICT;

CREATE TABLE discussions (
 id INTEGER PRIMARY KEY,
 forum_id INTEGER NOT NULL REFERENCES forums(id),
 title TEXT NOT NULL,
 author TEXT,
 content TEXT,
 created_at TEXT,
 modified_at TEXT,
 removed_at TEXT
) STRICT;

CREATE TABLE notifications (
 id INTEGER PRIMARY KEY,
 course_id INTEGER REFERENCES courses(id),
 type TEXT NOT NULL,
 title TEXT NOT NULL,
 message TEXT NOT NULL,
 created_at TEXT NOT NULL,
 sent_at TEXT,
 is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1))
) STRICT;

CREATE TABLE preferences (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
) STRICT;

CREATE TABLE sync_status (
 id INTEGER PRIMARY KEY,
 course_id INTEGER REFERENCES courses(id),
 source TEXT NOT NULL,
 last_attempt TEXT NOT NULL,
 last_success TEXT,
 status TEXT NOT NULL CHECK(status IN ('success','partial','error')),
 error_message TEXT,
 UNIQUE(course_id,source)
) STRICT;
CREATE UNIQUE INDEX global_sync ON sync_status(source) WHERE course_id IS NULL;
CREATE INDEX grades_course ON grades(course_id);
CREATE INDEX files_course ON materials(course_id);
CREATE INDEX forums_course ON forums(course_id);
CREATE INDEX discussions_forum ON discussions(forum_id);
CREATE INDEX notifications_course ON notifications(course_id);
PRAGMA application_id=1296257106;
PRAGMA user_version=1;
`;
