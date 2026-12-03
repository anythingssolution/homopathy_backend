-- Manual SQL only. Select the clinic DB and run this complete file.
-- Safe to rerun: creates three masters, copies/verifies legacy data if present,
-- then drops the legacy table only after verification. No migration tracking writes.
CREATE TABLE IF NOT EXISTS master_cities (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 state_name VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
 city_name VARCHAR(100) NOT NULL,
 normalized_name VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
 is_active TINYINT(1) NOT NULL DEFAULT 1,
 UNIQUE KEY uq_city_state_name (state_name,normalized_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS master_areas (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 city_id BIGINT UNSIGNED NOT NULL,
 area_name VARCHAR(150) NOT NULL,
 normalized_name VARCHAR(150) COLLATE utf8mb4_bin NOT NULL,
 is_active TINYINT(1) NOT NULL DEFAULT 1,
 UNIQUE KEY uq_area_city_name (city_id,normalized_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS master_vidhan_sabhas (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 state_name VARCHAR(100) COLLATE utf8mb4_bin NOT NULL,
 vidhan_sabha_name VARCHAR(150) NOT NULL,
 normalized_name VARCHAR(150) COLLATE utf8mb4_bin NOT NULL,
 is_active TINYINT(1) NOT NULL DEFAULT 1,
 UNIQUE KEY uq_assembly_state_name (state_name,normalized_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @address_old_exists = (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='master_patient_address_options');
SET @address_sql = IF(@address_old_exists=1,
 'INSERT INTO master_cities (state_name,city_name,normalized_name,is_active) SELECT state_key,display_value,normalized_value,is_active FROM master_patient_address_options WHERE field_type=''city'' ON DUPLICATE KEY UPDATE id=master_cities.id', 'SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
-- Normally all parents already exist; retain orphaned legacy area scopes too.
SET @address_sql = IF(@address_old_exists=1,
 'INSERT INTO master_cities (state_name,city_name,normalized_name) SELECT state_key,city_key,city_key FROM master_patient_address_options WHERE field_type=''area_name'' AND city_key<>'''' ON DUPLICATE KEY UPDATE id=master_cities.id', 'SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
SET @address_sql = IF(@address_old_exists=1,
 'INSERT INTO master_vidhan_sabhas (state_name,vidhan_sabha_name,normalized_name,is_active) SELECT state_key,display_value,normalized_value,is_active FROM master_patient_address_options WHERE field_type=''vidhan_sabha'' ON DUPLICATE KEY UPDATE id=master_vidhan_sabhas.id', 'SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
SET @address_sql = IF(@address_old_exists=1,
 'INSERT INTO master_areas (city_id,area_name,normalized_name,is_active) SELECT c.id,o.display_value,o.normalized_value,o.is_active FROM master_patient_address_options o JOIN master_cities c ON c.state_name=o.state_key AND c.normalized_name=o.city_key WHERE o.field_type=''area_name'' ON DUPLICATE KEY UPDATE id=master_areas.id', 'SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;

SET @address_mismatch=0;
SET @address_sql=IF(@address_old_exists=1,
 'SELECT COUNT(*) INTO @address_mismatch FROM master_patient_address_options o LEFT JOIN master_cities c ON c.state_name=o.state_key AND c.normalized_name=CASE WHEN o.field_type=''city'' THEN o.normalized_value ELSE o.city_key END LEFT JOIN master_areas a ON a.city_id=c.id AND a.normalized_name=o.normalized_value LEFT JOIN master_vidhan_sabhas v ON v.state_name=o.state_key AND v.normalized_name=o.normalized_value WHERE NOT (CASE o.field_type WHEN ''city'' THEN c.id IS NOT NULL AND c.is_active=o.is_active WHEN ''area_name'' THEN a.id IS NOT NULL AND a.is_active=o.is_active WHEN ''vidhan_sabha'' THEN v.id IS NOT NULL AND v.is_active=o.is_active ELSE FALSE END)', 'SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
-- On mismatch, fail visibly and retain the old table, including when a SQL
-- client continues execution after errors. Never drop on an unverified copy.
SET @address_sql=IF(@address_mismatch=0,'SELECT 1','SELECT address_migration_verification_failed FROM information_schema.TABLES LIMIT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
SET @address_sql=IF(@address_old_exists=1 AND @address_mismatch=0,'DROP TABLE master_patient_address_options','SELECT 1');
PREPARE address_stmt FROM @address_sql;
EXECUTE address_stmt;
DEALLOCATE PREPARE address_stmt;
