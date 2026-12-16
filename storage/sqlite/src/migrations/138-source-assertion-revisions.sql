-- What decided a source's assertions. A projection run whose definition has the same one applies as
-- a delta of the source, so a change that no assertion can tell, such as a property nothing maps,
-- reads only what the dataset changed. Sources written before this keep NULL and need every
-- revision to match, as before.
ALTER TABLE ontology_sources ADD COLUMN assertion_revision TEXT;
