<?php
/**
 * Plugin Name: ODR RRUFF CIF Viewer
 * Description: Reads a CIF and creates the AMC header
 * Version: 1.5.7
 * Author: Nathan
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'CIF_VIEWER_VERSION', '1.5.7' );
define( 'CIF_VIEWER_URL', plugin_dir_url( __FILE__ ) );
define( 'CIF_VIEWER_TOKEN_URL', 'https://www.rruff.net/odr_rruff/api/v4/token' );
define( 'CIF_VIEWER_RECORD_URL', 'https://www.rruff.net/odr_rruff/api/v4/dataset/record/' );
define( 'CIF_VIEWER_FILE_URL', 'https://www.rruff.net/odr_rruff/api/v4/file/' );
// POST <base>/record/<record_uuid>/<field_uuid>/value sets a text field.
define( 'CIF_VIEWER_API_BASE', 'https://www.rruff.net/odr_rruff/api/v4' );
// POST /file uploads a file into a record's file field (multipart form).
define( 'CIF_VIEWER_UPLOAD_URL', 'https://www.rruff.net/odr_rruff/api/v4/file' );
// GET template/<database_uuid> lists every field of a database, including empty ones a record leaves out.
define( 'CIF_VIEWER_TEMPLATE_URL', 'https://www.rruff.net/odr_rruff/api/v4/template/' );
// The ODR symmetry database the [odr_rruff_symmetry] page lists, and its every
// record UUID (a limit of 0 returns all of them).
define( 'CIF_VIEWER_SYMMETRY_DATABASE_UUID', 'e1caf946bba4b04aa57262848214' );
define( 'CIF_VIEWER_SYMMETRY_LIST_URL', 'https://www.rruff.net/odr_rruff/api/v4/search/database/' . CIF_VIEWER_SYMMETRY_DATABASE_UUID . '/records/0/0.json' );
// How many records the daily sync fetches: new ones first, then existing ones
// in turn, so edits in ODR reach the list within about a month.
define( 'CIF_VIEWER_SYMMETRY_SYNC_BATCH', 25 );

// Where to look for the .env holding the API credentials. It should live above
// the web root so it can't be downloaded; define CIF_VIEWER_ENV_DIR in
// wp-config.php to point somewhere else.
function cif_viewer_env_dirs() {
	if ( defined( 'CIF_VIEWER_ENV_DIR' ) ) {
		return array( CIF_VIEWER_ENV_DIR );
	}
	return array( dirname( ABSPATH ), ABSPATH );
}

// Directory path for messages, with the trailing slash dropped.
function cif_viewer_env_dir_label( $dir ) {
	return rtrim( $dir, '/\\' );
}

// Records why the server couldn't get a token (and logs it), so the shortcode
// can show the reason to admins instead of the page just failing with a 403.
function cif_viewer_token_error( $message = null ) {
	static $error = '';
	if ( null !== $message ) {
		$error = $message;
		error_log( 'CIF Viewer: ' . $message );
	}
	return $error;
}

// Path of the .env file that was found, or '' if none was.
function cif_viewer_env_file() {
	foreach ( cif_viewer_env_dirs() as $dir ) {
		$file = rtrim( $dir, '/\\' ) . '/.env';
		if ( is_readable( $file ) ) {
			return $file;
		}
	}
	return '';
}

// Returns the KEY => value pairs from the .env file, loaded once. Only the file
// is read, never the server environment, so a generic name like
// "username" can't pick up an unrelated system variable (on Windows,
// getenv('username') is the OS account name).
function cif_viewer_dotenv() {
	static $values = null;
	if ( null !== $values ) {
		return $values;
	}
	$values = array();

	$file = cif_viewer_env_file();
	if ( '' === $file ) {
		return $values;
	}

	if ( file_exists( __DIR__ . '/vendor/autoload.php' ) ) {
		require_once __DIR__ . '/vendor/autoload.php';
	}
	if ( class_exists( 'Dotenv\Dotenv' ) ) {
		$values = Dotenv\Dotenv::parse( file_get_contents( $file ) );
		return $values;
	}

	// No Composer install - parse the KEY=value lines ourselves.
	foreach ( file( $file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES ) as $line ) {
		$line = trim( $line );
		if ( '' === $line || '#' === $line[0] || false === strpos( $line, '=' ) ) {
			continue;
		}
		list( $key, $value ) = array_map( 'trim', explode( '=', $line, 2 ) );
		if ( strlen( $value ) >= 2 && ( '"' === $value[0] || "'" === $value[0] ) && substr( $value, -1 ) === $value[0] ) {
			$value = substr( $value, 1, -1 );
		}
		$values[ $key ] = $value;
	}
	return $values;
}

// Exchanges the .env credentials for an ODR API token server-to-server, so the
// secret never reaches the browser. The token is cached until shortly before
// it expires so page views don't each hit the token endpoint. The same account
// looks records up and sends minimal CIFs, so it needs edit rights on AMCSD.
function cif_viewer_generate_token() {
	$cached = get_transient( 'cif_viewer_api_token_cache' );
	if ( $cached ) {
		return $cached;
	}

	// Same username / password names as the standalone app's .env.
	$dotenv   = cif_viewer_dotenv();
	$username = isset( $dotenv['username'] ) ? $dotenv['username'] : '';
	$password = isset( $dotenv['password'] ) ? $dotenv['password'] : '';
	if ( '' === $username || '' === $password ) {
		$env_file = cif_viewer_env_file();
		if ( '' === $env_file ) {
			cif_viewer_token_error( 'no .env file found - put it in one of: ' . implode( ', ', array_map( 'cif_viewer_env_dir_label', cif_viewer_env_dirs() ) ) . ' (not the plugin folder)' );
		} else {
			cif_viewer_token_error( 'found ' . $env_file . ' but it has no username / password values' );
		}
		return '';
	}

	$res = wp_remote_post(
		CIF_VIEWER_TOKEN_URL,
		array(
			'headers' => array( 'Content-Type' => 'application/json' ),
			'body'    => wp_json_encode( array( 'username' => $username, 'password' => $password ) ),
			'timeout' => 15,
		)
	);
	if ( is_wp_error( $res ) ) {
		cif_viewer_token_error( 'token request to ' . CIF_VIEWER_TOKEN_URL . ' failed: ' . $res->get_error_message() );
		return '';
	}
	$code = wp_remote_retrieve_response_code( $res );
	$body = wp_remote_retrieve_body( $res );
	if ( $code < 200 || $code >= 300 ) {
		cif_viewer_token_error( 'token request was rejected with HTTP ' . $code . ' - check the credentials in the .env' );
		return '';
	}

	$data  = json_decode( $body, true );
	$token = is_array( $data ) ? ( $data['token']['value'] ?? $data['token'] ?? $data['access_token'] ?? $data['jwt'] ?? '' ) : trim( $body );
	if ( ! is_string( $token ) || '' === $token ) {
		cif_viewer_token_error( 'token response did not include a token' );
		return '';
	}

	// Cache until a minute before the JWT's own expiry, or 30 minutes if it
	// doesn't carry one.
	$ttl   = 30 * MINUTE_IN_SECONDS;
	$parts = explode( '.', $token );
	if ( 3 === count( $parts ) ) {
		$payload = json_decode( base64_decode( strtr( $parts[1], '-_', '+/' ) ), true );
		if ( isset( $payload['exp'] ) ) {
			$ttl = (int) $payload['exp'] - time() - MINUTE_IN_SECONDS;
		}
	}
	if ( $ttl > 0 ) {
		set_transient( 'cif_viewer_api_token_cache', $token, $ttl );
	}

	return $token;
}

// The token from the .env, falling back to the one saved on the settings page.
// Returns array( token, source ) - source is '.env', 'settings page' or ''.
function cif_viewer_api_token() {
	$token = cif_viewer_generate_token();
	if ( '' !== $token ) {
		return array( $token, '.env' );
	}
	$token = get_option( 'cif_viewer_api_token', '' );
	return array( $token, '' === $token ? '' : 'settings page' );
}

// Error response for the record route. Only admins get the detail, since it can
// name server paths; visitors just see the generic message.
function cif_viewer_rest_error( $message, $detail, $status ) {
	if ( '' !== $detail && current_user_can( 'manage_options' ) ) {
		$message .= ' Server said: ' . $detail;
	}
	return new WP_Error( 'cif_viewer_record', $message, array( 'status' => $status ) );
}

// GETs an API URL server-to-server and decodes its JSON, or returns a WP_Error.
// The browser can't call the API itself: requests with an Authorization header
// need a CORS preflight, and the API answers OPTIONS with 405, so the browser
// reports "Failed to fetch".
function cif_viewer_api_get( $url ) {
	$body = cif_viewer_api_get_text( $url );
	if ( is_wp_error( $body ) ) {
		return $body;
	}
	$data = json_decode( $body, true );
	if ( null === $data ) {
		return cif_viewer_rest_error( 'The API returned a record that is not valid JSON.', '', 502 );
	}
	return $data;
}

// GETs an API URL server-to-server and returns its body as text, or a WP_Error.
function cif_viewer_api_get_text( $url ) {
	list( $token, $token_source ) = cif_viewer_api_token();
	if ( '' === $token ) {
		return cif_viewer_rest_error( 'The server could not get an API token.', cif_viewer_token_error(), 500 );
	}

	$res = wp_remote_get(
		$url,
		array(
			'headers' => array( 'Authorization' => 'Bearer ' . $token ),
			'timeout' => 20,
		)
	);
	if ( is_wp_error( $res ) ) {
		return cif_viewer_rest_error( 'The record request to the API failed.', $res->get_error_message(), 502 );
	}

	$code = wp_remote_retrieve_response_code( $res );
	if ( 401 === $code || 403 === $code ) {
		// Drop the cached token so the next request logs in afresh.
		delete_transient( 'cif_viewer_api_token_cache' );
		return cif_viewer_rest_error( 'Request failed: ' . $code . ' - the API rejected the token.', 'token came from the ' . $token_source, $code );
	}
	if ( $code < 200 || $code >= 300 ) {
		return cif_viewer_rest_error( 'Request failed: ' . $code . '.', '', 404 === $code ? 404 : 502 );
	}

	return trim( wp_remote_retrieve_body( $res ) );
}

// Fetches an ODR record for the converter.
function cif_viewer_rest_record( WP_REST_Request $request ) {
	$data = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $request['uuid'] ) );
	if ( is_wp_error( $data ) ) {
		return $data;
	}
	cif_viewer_allow_cif_files( $data );
	return rest_ensure_response( $data );
}

// The CIF files of the records handed out are the only files the file route serves, so it
// can't be used to download any other file the API account can see. ODR's own download
// links ask for a reCAPTCHA; the API's file route doesn't, with a token.
function cif_viewer_allow_cif_files( $record ) {
	foreach ( isset( $record['fields'] ) ? $record['fields'] : array() as $field ) {
		if ( ! in_array( $field['field_name'], array( 'Original CIF', 'Minimal CIF' ), true ) || empty( $field['files'] ) ) {
			continue;
		}
		foreach ( $field['files'] as $file ) {
			set_transient( 'cif_viewer_cif_file_' . $file['file_uuid'], 1, DAY_IN_SECONDS );
		}
	}
}

// Fetches one record's CIF file for the converter, as { text }.
function cif_viewer_rest_file( WP_REST_Request $request ) {
	$uuid = strtolower( $request['uuid'] );
	if ( ! get_transient( 'cif_viewer_cif_file_' . $uuid ) ) {
		return new WP_Error( 'cif_viewer_record', 'That file is not a CIF of a record looked up here.', array( 'status' => 404 ) );
	}
	$text = cif_viewer_api_get_text( CIF_VIEWER_FILE_URL . rawurlencode( $uuid ) );
	// Old CIFs can carry Latin-1 bytes, which would make the JSON response fail to encode.
	return is_wp_error( $text ) ? $text : rest_ensure_response( array( 'text' => wp_check_invalid_utf8( $text, true ) ) );
}

// --- The symmetry page's data ---

// What the symmetry list shows of one record. Same shape as indexEntry() in
// scripts/symmetry_index.js.
function cif_viewer_symmetry_entry( $record ) {
	$f = array();
	foreach ( isset( $record['fields'] ) ? $record['fields'] : array() as $field ) {
		$f[ $field['field_name'] ] = isset( $field['value'] ) ? $field['value'] : '';
	}
	$get = function ( $name ) use ( $f ) {
		return isset( $f[ $name ] ) ? $f[ $name ] : '';
	};
	return array(
		'uuid'       => (string) $record['record_uuid'],
		'id'         => (int) $get( 'GroupID' ),
		'name'       => (string) $get( 'SpaceGroupName' ),
		'number'     => (int) $get( 'SpaceGroupNumber' ),
		'system'     => (string) $get( 'CrystalSystem' ),
		'pointGroup' => (string) $get( 'PointGroup' ),
		'lattice'    => (string) $get( 'Lattice' ),
	);
}

// The list of every space group: the copy the daily sync keeps in the options
// table, or the plugin's data/symmetry_index.json (scripts/symmetry_index.js)
// before the first sync. The API's dataset/<uuid>.json only gives this account
// 100 records, which is why the list is built up one record at a time.
function cif_viewer_symmetry_index() {
	$stored = get_option( 'cif_viewer_symmetry_index' );
	if ( is_array( $stored ) && ! empty( $stored['groups'] ) ) {
		return $stored;
	}
	$file   = plugin_dir_path( __FILE__ ) . 'data/symmetry_index.json';
	$seed   = file_exists( $file ) ? json_decode( file_get_contents( $file ), true ) : null;
	$groups = is_array( $seed ) && isset( $seed['groups'] ) ? $seed['groups'] : array();
	return array(
		'groups'   => $groups,
		'cursor'   => 0,
		'syncedAt' => 0,
	);
}

// The daily sync: one call for every record UUID, then each new record and a
// batch of existing ones fetched on their own, a second apart. Records no
// longer in the database drop out of the list.
function cif_viewer_symmetry_sync() {
	$list = cif_viewer_api_get( CIF_VIEWER_SYMMETRY_LIST_URL );
	if ( is_wp_error( $list ) || ! isset( $list['records'] ) ) {
		return;
	}
	$listed = array();
	foreach ( $list['records'] as $r ) {
		if ( ! empty( $r['unique_id'] ) ) {
			$listed[ $r['unique_id'] ] = true;
		}
	}

	$index   = cif_viewer_symmetry_index();
	$entries = array();
	foreach ( $index['groups'] as $g ) {
		if ( isset( $listed[ $g['uuid'] ] ) ) {
			$entries[ $g['uuid'] ] = $g;
		}
	}
	$kept   = array_keys( $entries );
	$added  = array_slice( array_keys( array_diff_key( $listed, $entries ) ), 0, CIF_VIEWER_SYMMETRY_SYNC_BATCH );
	$count  = min( count( $kept ), CIF_VIEWER_SYMMETRY_SYNC_BATCH - count( $added ) );
	$cursor = (int) $index['cursor'];
	$fetch  = $added;
	for ( $i = 0; $i < $count; $i++ ) {
		$fetch[] = $kept[ ( $cursor + $i ) % count( $kept ) ];
	}

	foreach ( $fetch as $uuid ) {
		sleep( 1 );
		$record = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $uuid ) );
		if ( ! is_wp_error( $record ) && isset( $record['database_uuid'] ) && CIF_VIEWER_SYMMETRY_DATABASE_UUID === $record['database_uuid'] ) {
			$entries[ $uuid ] = cif_viewer_symmetry_entry( $record );
		}
	}

	$groups = array_values( $entries );
	usort(
		$groups,
		function ( $a, $b ) {
			return $a['id'] - $b['id'];
		}
	);
	update_option(
		'cif_viewer_symmetry_index',
		array(
			'groups'   => $groups,
			'cursor'   => count( $kept ) ? ( $cursor + $count ) % count( $kept ) : 0,
			'syncedAt' => time(),
		),
		false
	);
}
add_action( 'cif_viewer_symmetry_sync', 'cif_viewer_symmetry_sync' );

// Scheduled here rather than only on activation, since updating the plugin
// doesn't run the activation hook.
function cif_viewer_schedule_symmetry_sync() {
	if ( ! wp_next_scheduled( 'cif_viewer_symmetry_sync' ) ) {
		wp_schedule_event( time() + HOUR_IN_SECONDS, 'daily', 'cif_viewer_symmetry_sync' );
	}
}
add_action( 'init', 'cif_viewer_schedule_symmetry_sync' );

function cif_viewer_unschedule_symmetry_sync() {
	wp_clear_scheduled_hook( 'cif_viewer_symmetry_sync' );
}
register_deactivation_hook( __FILE__, 'cif_viewer_unschedule_symmetry_sync' );

function cif_viewer_rest_symmetry_index() {
	$index = cif_viewer_symmetry_index();
	return rest_ensure_response( array( 'groups' => $index['groups'] ) );
}

// One symmetry record, cached for 12 hours. Only records of the symmetry
// database are passed on.
function cif_viewer_rest_symmetry_record( WP_REST_Request $request ) {
	$uuid      = $request['uuid'];
	$cache_key = 'cif_viewer_symmetry_' . md5( $uuid );
	$data      = get_transient( $cache_key );
	if ( false === $data ) {
		$data = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $uuid ) );
		if ( is_wp_error( $data ) ) {
			return $data;
		}
		if ( ! isset( $data['database_uuid'] ) || CIF_VIEWER_SYMMETRY_DATABASE_UUID !== $data['database_uuid'] ) {
			return cif_viewer_rest_error( 'That record is not in the symmetry database.', '', 404 );
		}
		set_transient( $cache_key, $data, 12 * HOUR_IN_SECONDS );
	}
	return rest_ensure_response( $data );
}

// What Send writes for each kind of file: the record's file field and the text field holding the
// same text, the part of the file name between the mineral and the database code, the extension,
// the file's type and how it is called in messages.
function cif_viewer_record_file_kinds() {
	return array(
		'minimal-cif' => array(
			'file_field' => 'Minimal CIF',
			'text_field' => 'Minimal CIF Contents',
			'name_part'  => 'minimal',
			'extension'  => 'cif',
			'type'       => 'chemical/x-cif',
			'label'      => 'minimal CIF',
			'what'       => 'CIF',
		),
		'amc-file'    => array(
			'file_field' => 'AMC File',
			'text_field' => 'AMC File Contents',
			'name_part'  => '',
			'extension'  => 'amc',
			'type'       => 'text/plain',
			'label'      => 'AMC file',
			'what'       => 'AMC file',
		),
	);
}

function cif_viewer_rest_minimal_cif( WP_REST_Request $request ) {
	return cif_viewer_rest_record_file( $request, 'minimal-cif' );
}

function cif_viewer_rest_amc_file( WP_REST_Request $request ) {
	return cif_viewer_rest_record_file( $request, 'amc-file' );
}

// Sends a file to the record, replacing what is there, for admins only: a CIF made in AMC -> CIF
// as the Minimal CIF file (Mineral__minimal__<code>.cif) and Minimal CIF Contents text, or an AMC
// file made in CIF -> AMC as the AMC File (Mineral__<code>.amc) and AMC File Contents text (ODR's
// renamer may rename the file). The record is looked up first for the field UUIDs; a field with
// no value is left out of the record, so then it comes from the database's template. The file
// goes first: an old file still there afterwards is only deleted once the new one is in the
// field, so a failed upload changes nothing. The text ODR stores is checked against what was sent.
function cif_viewer_rest_record_file( WP_REST_Request $request, $kind ) {
	$k           = cif_viewer_record_file_kinds()[ $kind ];
	$record_uuid = (string) $request->get_param( 'recordUuid' );
	$text        = (string) $request->get_param( 'text' );
	if ( ! preg_match( '/^[0-9a-fA-F]{1,64}$/', $record_uuid ) ) {
		return cif_viewer_rest_error( 'Missing or invalid record UUID.', '', 400 );
	}
	if ( '' === trim( $text ) ) {
		return cif_viewer_rest_error( 'There is no ' . $k['what'] . ' to send.', '', 400 );
	}
	if ( strlen( $text ) > 2 * MB_IN_BYTES ) {
		return cif_viewer_rest_error( 'The ' . $k['what'] . ' is too large to send.', '', 413 );
	}

	$record = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $record_uuid ) );
	if ( is_wp_error( $record ) ) {
		return $record;
	}
	list( $token, $token_source ) = cif_viewer_api_token();
	if ( '' === $token ) {
		return cif_viewer_rest_error( 'The server could not get an API token.', cif_viewer_token_error(), 500 );
	}
	$result = cif_viewer_put_record_file( $kind, $record, $text, $token, $token_source );
	return is_wp_error( $result ) ? $result : rest_ensure_response( $result );
}

// Puts the text into the record (fetched just before) as a file and as text: see
// cif_viewer_rest_record_file. Returns { replaced, fileName, removed, length } or a WP_Error.
function cif_viewer_put_record_file( $kind, $record, $text, $token, $token_source ) {
	$k           = cif_viewer_record_file_kinds()[ $kind ];
	$record_uuid = $record['record_uuid'];
	$template    = null;
	$file_field  = cif_viewer_minimal_cif_field( $record, $k['file_field'], $template );
	if ( is_wp_error( $file_field ) ) {
		return $file_field;
	}
	$text_field = cif_viewer_minimal_cif_field( $record, $k['text_field'], $template );
	if ( is_wp_error( $text_field ) ) {
		return $text_field;
	}

	// The file.
	$name_part = function ( $name ) use ( $record ) {
		foreach ( isset( $record['fields'] ) ? $record['fields'] : array() as $f ) {
			if ( $name === $f['field_name'] && isset( $f['value'] ) && is_string( $f['value'] ) ) {
				return preg_replace( '/[^\w.-]+/', '_', $f['value'] );
			}
		}
		return '';
	};
	$file_name = implode( '__', array_filter( array( $name_part( 'Mineral' ), $k['name_part'], $name_part( 'database_code_amcsd' ) ) ) ) . '.' . $k['extension'];
	$dotenv    = cif_viewer_dotenv();
	$email     = isset( $dotenv['user_email'] ) ? $dotenv['user_email'] : ( isset( $dotenv['username'] ) ? $dotenv['username'] : '' );
	$form      = array(
		'name'                => $file_name,
		'dataset_uuid'        => isset( $record['database_uuid'] ) ? $record['database_uuid'] : '',
		'template_field_uuid' => isset( $file_field['template_field_uuid'] ) ? (string) $file_field['template_field_uuid'] : '',
		'user_email'          => $email,
		'field_uuid'          => $file_field['field_uuid'],
		'record_uuid'         => $record_uuid,
	);
	$boundary  = 'cifviewer' . wp_generate_password( 24, false );
	$body      = '';
	foreach ( $form as $key => $value ) {
		$body .= "--$boundary\r\nContent-Disposition: form-data; name=\"$key\"\r\n\r\n$value\r\n";
	}
	$body .= "--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"$file_name\"\r\nContent-Type: {$k['type']}\r\n\r\n$text\r\n--$boundary--\r\n";

	$updated = cif_viewer_api_write(
		CIF_VIEWER_UPLOAD_URL,
		'POST',
		array( 'Content-Type' => 'multipart/form-data; boundary=' . $boundary ),
		$body,
		$token,
		$token_source
	);
	if ( is_wp_error( $updated ) ) {
		return $updated;
	}
	$old_uuids = array_column( isset( $file_field['files'] ) ? $file_field['files'] : array(), 'file_uuid' );
	$after     = cif_viewer_field_files( $updated, $file_field['field_uuid'] );
	if ( ! array_diff( array_column( $after, 'file_uuid' ), $old_uuids ) ) {
		return cif_viewer_rest_error( 'The upload went through, but the new file is not in the ' . $k['file_field'] . ' field, so nothing else was changed.', '', 502 );
	}
	$removed = 0;
	foreach ( $after as $old ) {
		if ( ! in_array( $old['file_uuid'], $old_uuids, true ) ) {
			continue;
		}
		$deleted = cif_viewer_api_write( CIF_VIEWER_FILE_URL . rawurlencode( $old['file_uuid'] ), 'DELETE', array(), null, $token, $token_source );
		if ( is_wp_error( $deleted ) ) {
			return cif_viewer_rest_error( 'The new file was uploaded, but the old ' . $k['label'] . ' (' . $old['original_name'] . ') could not be deleted.', $deleted->get_error_message(), 502 );
		}
		$updated = $deleted;
		$removed++;
	}
	cif_viewer_allow_cif_files( $updated );

	// The text.
	$replaced = $removed > 0 || ! empty( $old_uuids ) || ( isset( $text_field['value'] ) && is_string( $text_field['value'] ) && '' !== trim( $text_field['value'] ) );
	$updated  = cif_viewer_api_write(
		CIF_VIEWER_API_BASE . '/record/' . rawurlencode( $record_uuid ) . '/' . rawurlencode( $text_field['field_uuid'] ) . '/value',
		'POST',
		array( 'Content-Type' => 'application/json' ),
		wp_json_encode( array( 'value' => $text ) ),
		$token,
		$token_source
	);
	if ( is_wp_error( $updated ) ) {
		return cif_viewer_rest_error( 'The file was sent, but writing the ' . $k['text_field'] . ' failed.', $updated->get_error_message(), 502 );
	}
	$stored = null;
	foreach ( isset( $updated['fields'] ) ? $updated['fields'] : array() as $f ) {
		if ( $f['field_uuid'] === $text_field['field_uuid'] ) {
			$stored = isset( $f['value'] ) ? (string) $f['value'] : '';
		}
	}
	$normalize = function ( $v ) {
		return trim( str_replace( "\r\n", "\n", (string) $v ) );
	};
	if ( null === $stored || $normalize( $stored ) !== $normalize( $text ) ) {
		return cif_viewer_rest_error( 'The file was sent, but the ' . $k['text_field'] . ' ODR stored is not the ' . $k['what'] . ' that was sent.', '', 502 );
	}
	return array(
		'replaced' => $replaced,
		'fileName' => $file_name,
		'removed'  => $removed,
		'length'   => strlen( $text ),
	);
}

// --- A new AMCSD record from Paper Table -> AMC ---
// The databases a new AMCSD record is made in and linked to: the AMCSD records (named by their
// code), the Bibliography (named by Reference ID) and the IMA minerals (named by the mineral).
define( 'CIF_VIEWER_AMCSD_DATABASE_UUID', 'bf04d8bf310bcf7a1126d2f042c6' );
define( 'CIF_VIEWER_BIBLIOGRAPHY_DATABASE_UUID', 'e7e7e1706e6163550eb03129883a' );
define( 'CIF_VIEWER_IMA_DATABASE_UUID', '8737e9e4212f5eac3703aeeb5cae' );

// A database's records as array( array( uuid, name ) ), every one of them (a limit of 0). The
// Bibliography and IMA lists are kept for a day ($max_age); 0 reads the list now (the AMCSD
// codes, read when a code is given out).
function cif_viewer_record_list( $database_uuid, $max_age = DAY_IN_SECONDS ) {
	$key    = 'cif_viewer_list_' . $database_uuid;
	$stored = $max_age > 0 ? get_transient( $key ) : false;
	if ( is_array( $stored ) && time() - $stored['time'] < $max_age ) {
		return $stored['records'];
	}
	$data = cif_viewer_api_get( CIF_VIEWER_API_BASE . '/search/database/' . rawurlencode( $database_uuid ) . '/records/0/0.json' );
	if ( is_wp_error( $data ) ) {
		return $data;
	}
	$records = array();
	foreach ( isset( $data['records'] ) ? $data['records'] : array() as $r ) {
		$records[] = array( (string) $r['unique_id'], (string) $r['record_name'] );
	}
	if ( CIF_VIEWER_AMCSD_DATABASE_UUID !== $database_uuid ) {
		set_transient( $key, array( 'time' => time(), 'records' => $records ), DAY_IN_SECONDS );
	}
	return $records;
}

// The IMA mineral names for the Name box's list, as { minerals: [{ name, uuid }] }.
function cif_viewer_rest_minerals() {
	$records = cif_viewer_record_list( CIF_VIEWER_IMA_DATABASE_UUID );
	if ( is_wp_error( $records ) ) {
		return $records;
	}
	$minerals = array();
	foreach ( $records as $r ) {
		if ( '' !== $r[1] ) {
			$minerals[] = array( 'name' => $r[1], 'uuid' => $r[0] );
		}
	}
	usort(
		$minerals,
		function ( $a, $b ) {
			return strcasecmp( $a['name'], $b['name'] );
		}
	);
	return rest_ensure_response( array( 'minerals' => $minerals ) );
}

// The IMA mineral record of this name (case ignored), null when there is none.
function cif_viewer_find_mineral( $name ) {
	$wanted = strtolower( trim( (string) $name ) );
	$records = cif_viewer_record_list( CIF_VIEWER_IMA_DATABASE_UUID );
	if ( is_wp_error( $records ) ) {
		return $records;
	}
	foreach ( $records as $r ) {
		if ( '' !== $wanted && strtolower( trim( $r[1] ) ) === $wanted ) {
			return $r;
		}
	}
	return null;
}

// The Bibliography record with this Reference ID, null when there is none. A reference added
// since the list was read is found by reading it again (at most once a minute).
function cif_viewer_find_reference( $reference_id ) {
	foreach ( array( DAY_IN_SECONDS, MINUTE_IN_SECONDS ) as $max_age ) {
		$records = cif_viewer_record_list( CIF_VIEWER_BIBLIOGRAPHY_DATABASE_UUID, $max_age );
		if ( is_wp_error( $records ) ) {
			return $records;
		}
		foreach ( $records as $r ) {
			if ( (string) $reference_id === $r[1] ) {
				return $r;
			}
		}
	}
	return null;
}

// A reference's Bibliography record, as { referenceId, record }.
function cif_viewer_rest_reference( WP_REST_Request $request ) {
	$id    = (string) $request['id'];
	$found = cif_viewer_find_reference( $id );
	if ( is_wp_error( $found ) ) {
		return $found;
	}
	if ( null === $found ) {
		return new WP_Error( 'cif_viewer_record', 'No reference with the ID ' . $id . '.', array( 'status' => 404 ) );
	}
	$record = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $found[0] ) );
	return is_wp_error( $record ) ? $record : rest_ensure_response( array( 'referenceId' => $id, 'record' => $record ) );
}

// The AMC's cell line: a b c alpha beta gamma and the space group.
define( 'CIF_VIEWER_AMC_CELL_LINE_RE', '/^\s*(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\d[\d.]*)\s+(\S+)\s*$/' );

// The AMC text with this code in its _database_code_amcsd line, which goes just before the cell
// line when the text has none.
function cif_viewer_with_amcsd_code( $text, $code ) {
	$line = '_database_code_amcsd ' . $code;
	if ( preg_match( '/^_database_code_amcsd\b.*$/m', $text ) ) {
		return preg_replace( '/^_database_code_amcsd\b.*$/m', $line, $text, 1 );
	}
	$lines = explode( "\n", $text );
	foreach ( $lines as $i => $l ) {
		if ( preg_match( CIF_VIEWER_AMC_CELL_LINE_RE, $l ) ) {
			array_splice( $lines, $i, 0, array( $line ) );
			break;
		}
	}
	return implode( "\n", $lines );
}

// The next AMCSD code: one more than the highest any record has, seven digits.
function cif_viewer_next_amcsd_code() {
	$records = cif_viewer_record_list( CIF_VIEWER_AMCSD_DATABASE_UUID, 0 );
	if ( is_wp_error( $records ) ) {
		return $records;
	}
	$highest = 0;
	foreach ( $records as $r ) {
		if ( preg_match( '/^\d+$/', $r[1] ) ) {
			$highest = max( $highest, (int) $r[1] );
		}
	}
	return str_pad( (string) ( $highest + 1 ), 7, '0', STR_PAD_LEFT );
}

// A save makes a dozen or more API calls; they are spaced a second apart, like the viewer's own.
function cif_viewer_api_pause() {
	static $last = 0.0;
	$wait = $last + 1.0 - microtime( true );
	if ( $wait > 0 ) {
		usleep( (int) ( $wait * 1000000 ) );
	}
	$last = microtime( true );
}

// Sets one text field of a record and checks what ODR stored; returns the updated record.
function cif_viewer_set_record_value( $record_uuid, $field, $value, $token, $token_source ) {
	cif_viewer_api_pause();
	$updated = cif_viewer_api_write(
		CIF_VIEWER_API_BASE . '/record/' . rawurlencode( $record_uuid ) . '/' . rawurlencode( $field['field_uuid'] ) . '/value',
		'POST',
		array( 'Content-Type' => 'application/json' ),
		wp_json_encode( array( 'value' => $value ) ),
		$token,
		$token_source
	);
	if ( is_wp_error( $updated ) ) {
		return $updated;
	}
	foreach ( isset( $updated['fields'] ) ? $updated['fields'] : array() as $f ) {
		if ( $f['field_uuid'] === $field['field_uuid'] && isset( $f['value'] ) && trim( (string) $f['value'] ) === trim( (string) $value ) ) {
			return $updated;
		}
	}
	return cif_viewer_rest_error( "ODR didn't store " . ( isset( $field['field_name'] ) ? $field['field_name'] : 'a field' ) . ' as sent.', '', 502 );
}

// Makes a new AMCSD record for an AMC file of one dataset (Paper Table -> AMC, Save as a new
// record), for admins only: the next AMCSD code is given out only now, so a record abandoned
// before saving uses none. The record is made, linked to the reference (by Reference ID) and the
// IMA mineral of that name (when there is one), its code, name, locality, cell and space group
// are set, and the AMC (with its _database_code_amcsd line) goes in as the AMC File and AMC File
// Contents (cif_viewer_rest_record_file). Another record given the same code meanwhile is found
// by reading the codes again once it is set, and the code moved on. One save runs at a time, and
// if a step fails the new record is deleted again, so nothing is left half made.
function cif_viewer_rest_new_amc_record( WP_REST_Request $request ) {
	$text         = str_replace( "\r\n", "\n", (string) $request->get_param( 'text' ) );
	$name         = trim( (string) $request->get_param( 'name' ) );
	$reference_id = trim( (string) $request->get_param( 'referenceId' ) );
	$locality     = trim( (string) $request->get_param( 'locality' ) );
	$make_public  = (bool) $request->get_param( 'makePublic' );
	if ( '' === trim( $text ) ) {
		return cif_viewer_rest_error( 'There is no AMC file to save.', '', 400 );
	}
	if ( strlen( $text ) > 2 * MB_IN_BYTES ) {
		return cif_viewer_rest_error( 'The AMC file is too large to send.', '', 413 );
	}
	$cell_lines = preg_grep( CIF_VIEWER_AMC_CELL_LINE_RE, explode( "\n", $text ) );
	if ( 1 !== count( $cell_lines ) ) {
		return cif_viewer_rest_error( $cell_lines ? 'The AMC has more than one dataset; a new record takes one.' : 'The AMC has no cell line (a b c alpha beta gamma space group).', '', 400 );
	}
	if ( '' === $name ) {
		$name = trim( strtok( $text, "\n" ) );
	}
	if ( '' === $name ) {
		return cif_viewer_rest_error( 'The record needs a name.', '', 400 );
	}
	if ( '' !== $reference_id && ! preg_match( '/^\d+$/', $reference_id ) ) {
		return cif_viewer_rest_error( 'The Reference ID is a number.', '', 400 );
	}

	if ( get_transient( 'cif_viewer_new_record_lock' ) ) {
		return cif_viewer_rest_error( 'Another new record is being saved; try again in a minute.', '', 409 );
	}
	set_transient( 'cif_viewer_new_record_lock', 1, 3 * MINUTE_IN_SECONDS );
	if ( function_exists( 'set_time_limit' ) ) {
		@set_time_limit( 180 ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
	}
	$result = cif_viewer_new_amc_record( $text, $name, $reference_id, $locality, $make_public );
	delete_transient( 'cif_viewer_new_record_lock' );
	return is_wp_error( $result ) ? $result : rest_ensure_response( $result );
}

function cif_viewer_new_amc_record( $text, $name, $reference_id, $locality, $make_public ) {
	// Everything that is only looked up comes first, so a mistake there makes no record.
	$reference = '' !== $reference_id ? cif_viewer_find_reference( $reference_id ) : null;
	if ( is_wp_error( $reference ) ) {
		return $reference;
	}
	if ( '' !== $reference_id && null === $reference ) {
		return cif_viewer_rest_error( 'No reference with the ID ' . $reference_id . '.', '', 400 );
	}
	$mineral = cif_viewer_find_mineral( $name );
	if ( is_wp_error( $mineral ) ) {
		return $mineral;
	}
	list( $token, $token_source ) = cif_viewer_api_token();
	if ( '' === $token ) {
		return cif_viewer_rest_error( 'The server could not get an API token.', cif_viewer_token_error(), 500 );
	}

	// POST dataset/<uuid>/record answers with a redirect to dataset/record/<new uuid>, which is
	// read without following it. With public_date the record is public at once (the API default
	// is private).
	cif_viewer_api_pause();
	$res = wp_remote_post(
		CIF_VIEWER_API_BASE . '/dataset/' . CIF_VIEWER_AMCSD_DATABASE_UUID . '/record',
		array(
			'headers'     => array( 'Authorization' => 'Bearer ' . $token ),
			'body'        => $make_public ? array( 'public_date' => gmdate( 'Y-m-d H:i:s' ) ) : array(),
			'redirection' => 0,
			'timeout'     => 30,
		)
	);
	if ( is_wp_error( $res ) ) {
		return cif_viewer_rest_error( 'The request to the API failed.', $res->get_error_message(), 502 );
	}
	$location = (string) wp_remote_retrieve_header( $res, 'location' );
	if ( ! preg_match( '#dataset/record/(\w+)#', $location, $m ) ) {
		$code = wp_remote_retrieve_response_code( $res );
		return cif_viewer_rest_error( 'POST /dataset/record failed: ' . $code . '.', substr( wp_remote_retrieve_body( $res ), 0, 300 ), 403 === $code ? 403 : 502 );
	}
	$record_uuid = $m[1];

	$cell_lines = array_values( preg_grep( CIF_VIEWER_AMC_CELL_LINE_RE, explode( "\n", $text ) ) );
	$result     = cif_viewer_fill_amc_record( $record_uuid, $text, $name, $reference_id, $reference, $mineral, $locality, $cell_lines[0], $token, $token_source );
	if ( is_wp_error( $result ) ) {
		// Nothing half made is left behind.
		cif_viewer_api_pause();
		$deleted = cif_viewer_api_write( CIF_VIEWER_API_BASE . '/record/' . rawurlencode( $record_uuid ), 'DELETE', array(), null, $token, $token_source );
		$note    = is_wp_error( $deleted )
			? ' The new record (' . $record_uuid . ') could not be deleted again.'
			: ' The new record was deleted again, so nothing was saved.';
		$data    = $result->get_error_data();
		return new WP_Error( 'cif_viewer_record', $result->get_error_message() . $note, $data );
	}
	$result['public'] = $make_public;
	return $result;
}

// Links, codes and fills the new record (see cif_viewer_rest_new_amc_record).
function cif_viewer_fill_amc_record( $record_uuid, $text, $name, $reference_id, $reference, $mineral, $locality, $cell_line, $token, $token_source ) {
	$links = array();
	if ( $reference ) {
		$links[] = array( 'database_uuid' => CIF_VIEWER_BIBLIOGRAPHY_DATABASE_UUID, 'record_uuid' => $reference[0] );
	}
	if ( $mineral ) {
		$links[] = array( 'database_uuid' => CIF_VIEWER_IMA_DATABASE_UUID, 'record_uuid' => $mineral[0] );
	}
	if ( $links ) {
		cif_viewer_api_pause();
		$linked = cif_viewer_api_write(
			CIF_VIEWER_API_BASE . '/dataset/record',
			'POST',
			array( 'Content-Type' => 'application/json' ),
			wp_json_encode( array( 'record_uuid' => $record_uuid, 'database_uuid' => CIF_VIEWER_AMCSD_DATABASE_UUID, 'records' => $links ) ),
			$token,
			$token_source
		);
		if ( is_wp_error( $linked ) ) {
			return $linked;
		}
		$linked_uuids = array_column( isset( $linked['records'] ) ? $linked['records'] : array(), 'record_uuid' );
		foreach ( $links as $l ) {
			if ( ! in_array( $l['record_uuid'], $linked_uuids, true ) ) {
				return cif_viewer_rest_error( 'ODR did not link the record to its reference and mineral.', '', 502 );
			}
		}
	}

	cif_viewer_api_pause();
	$record = cif_viewer_api_get( CIF_VIEWER_RECORD_URL . rawurlencode( $record_uuid ) );
	if ( is_wp_error( $record ) ) {
		return $record;
	}
	$template = null;
	$field    = function ( $field_name, $required ) use ( &$record, &$template ) {
		$f = cif_viewer_minimal_cif_field( $record, $field_name, $template );
		if ( is_wp_error( $f ) ) {
			return $required ? $f : null;
		}
		$f['field_name'] = $field_name;
		return $f;
	};
	$code_field = $field( 'database_code_amcsd', true );
	if ( is_wp_error( $code_field ) ) {
		return $code_field;
	}

	// The code, moved on if another record took the same one meanwhile.
	for ( $attempt = 0; ; $attempt++ ) {
		cif_viewer_api_pause();
		$code = cif_viewer_next_amcsd_code();
		if ( is_wp_error( $code ) ) {
			return $code;
		}
		$record = cif_viewer_set_record_value( $record_uuid, $code_field, $code, $token, $token_source );
		if ( is_wp_error( $record ) ) {
			return $record;
		}
		cif_viewer_api_pause();
		$codes = cif_viewer_record_list( CIF_VIEWER_AMCSD_DATABASE_UUID, 0 );
		if ( is_wp_error( $codes ) ) {
			return $codes;
		}
		$taken = false;
		foreach ( $codes as $r ) {
			if ( $code === $r[1] && $record_uuid !== $r[0] ) {
				$taken = true;
			}
		}
		if ( ! $taken ) {
			break;
		}
		if ( 2 === $attempt ) {
			return cif_viewer_rest_error( 'Another record took the code ' . $code . '; try again.', '', 409 );
		}
	}

	$cell   = preg_split( '/\s+/', trim( $cell_line ) );
	$values = array(
		array( 'Mineral', $name, true ),
		array( 'Locality', $locality, false ),
		array( 'a', $cell[0], false ),
		array( 'b', $cell[1], false ),
		array( 'c', $cell[2], false ),
		array( 'alpha', $cell[3], false ),
		array( 'beta', $cell[4], false ),
		array( 'gamma', $cell[5], false ),
		array( 'Space Group', ltrim( $cell[6], '*' ), false ),
	);
	foreach ( $values as $v ) {
		if ( '' === $v[1] ) {
			continue;
		}
		$f = $field( $v[0], $v[2] );
		if ( is_wp_error( $f ) ) {
			return $f;
		}
		if ( $f ) {
			$record = cif_viewer_set_record_value( $record_uuid, $f, $v[1], $token, $token_source );
			if ( is_wp_error( $record ) ) {
				return $record;
			}
		}
	}

	$amc  = cif_viewer_with_amcsd_code( $text, $code );
	$file = cif_viewer_put_record_file( 'amc-file', $record, $amc, $token, $token_source );
	if ( is_wp_error( $file ) ) {
		return $file;
	}
	return array(
		'recordUuid' => $record_uuid,
		'code'       => $code,
		'fileName'   => $file['fileName'],
		'text'       => $amc,
		'reference'  => $reference ? $reference_id : '',
		'mineral'    => $mineral ? $mineral[1] : '',
	);
}

// A field of the record by name, or from the database's template (fetched once into $template)
// when the record leaves it out for having no value.
function cif_viewer_minimal_cif_field( $record, $name, &$template ) {
	foreach ( isset( $record['fields'] ) ? $record['fields'] : array() as $f ) {
		if ( $name === $f['field_name'] ) {
			return $f;
		}
	}
	if ( null === $template ) {
		$template = cif_viewer_api_get( CIF_VIEWER_TEMPLATE_URL . rawurlencode( isset( $record['database_uuid'] ) ? $record['database_uuid'] : '' ) );
	}
	if ( is_wp_error( $template ) ) {
		return $template;
	}
	foreach ( isset( $template['fields'] ) ? $template['fields'] : array() as $f ) {
		if ( $name === $f['name'] ) {
			return array( 'field_uuid' => $f['field_uuid'], 'template_field_uuid' => $f['template_field_uuid'], 'files' => array() );
		}
	}
	return cif_viewer_rest_error( "That record's database has no " . $name . ' field.', '', 400 );
}

// The files in one field of a record.
function cif_viewer_field_files( $record, $field_uuid ) {
	foreach ( isset( $record['fields'] ) ? $record['fields'] : array() as $f ) {
		if ( $field_uuid === $f['field_uuid'] ) {
			return isset( $f['files'] ) ? $f['files'] : array();
		}
	}
	return array();
}

// Sends a write to the API with the account's token and decodes the record it answers
// with, or returns a WP_Error that includes the start of ODR's reply.
function cif_viewer_api_write( $url, $method, $headers, $body, $token, $token_source ) {
	$args = array(
		'method'  => $method,
		'headers' => array_merge( array( 'Authorization' => 'Bearer ' . $token ), $headers ),
		'timeout' => 30,
	);
	if ( null !== $body ) {
		$args['body'] = $body;
	}
	$res = wp_remote_request( $url, $args );
	if ( is_wp_error( $res ) ) {
		return cif_viewer_rest_error( 'The request to the API failed.', $res->get_error_message(), 502 );
	}
	$code = wp_remote_retrieve_response_code( $res );
	$request = $method . ' ' . preg_replace( '#^.*/api/v4#', '', (string) wp_parse_url( $url, PHP_URL_PATH ) );
	if ( 401 === $code ) {
		delete_transient( 'cif_viewer_api_token_cache' );
		return cif_viewer_rest_error( $request . ' failed: 401 - the API rejected the token.', 'token came from the ' . $token_source, 401 );
	}
	if ( 403 === $code ) {
		// The login worked but the account may not do this (e.g. no edit rights on the database).
		return cif_viewer_rest_error( $request . " failed: 403 - the API account isn't allowed to do this (it needs edit rights on AMCSD).", substr( wp_remote_retrieve_body( $res ), 0, 300 ), 403 );
	}
	if ( $code < 200 || $code >= 300 ) {
		return cif_viewer_rest_error( 'Request failed: ' . $code . '.', substr( wp_remote_retrieve_body( $res ), 0, 300 ), 502 );
	}
	$data = json_decode( wp_remote_retrieve_body( $res ), true );
	if ( ! is_array( $data ) ) {
		return cif_viewer_rest_error( 'The API reply was not a record.', '', 502 );
	}
	return $data;
}

function cif_viewer_register_rest_routes() {
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/record/(?P<uuid>[0-9a-fA-F]{1,64})',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_record',
			// Public like the viewer page itself; the uuid pattern keeps it to
			// record lookups only.
			'permission_callback' => '__return_true',
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/file/(?P<uuid>[0-9a-fA-F]{1,64})',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_file',
			// Public too; cif_viewer_rest_file only serves the CIFs of records looked up.
			'permission_callback' => '__return_true',
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/minimal-cif',
		array(
			'methods'             => 'POST',
			'callback'            => 'cif_viewer_rest_minimal_cif',
			// Writes to the database, so only admins (the REST nonce identifies them).
			'permission_callback' => function () {
				return current_user_can( 'manage_options' );
			},
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/amc-file',
		array(
			'methods'             => 'POST',
			'callback'            => 'cif_viewer_rest_amc_file',
			// Writes to the database, so only admins, like minimal-cif.
			'permission_callback' => function () {
				return current_user_can( 'manage_options' );
			},
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/minerals',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_minerals',
			'permission_callback' => '__return_true',
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/reference/(?P<id>\d{1,12})',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_reference',
			'permission_callback' => '__return_true',
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/new-amc-record',
		array(
			'methods'             => 'POST',
			'callback'            => 'cif_viewer_rest_new_amc_record',
			// Writes to the database, so only admins, like amc-file.
			'permission_callback' => function () {
				return current_user_can( 'manage_options' );
			},
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/symmetry',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_symmetry_index',
			'permission_callback' => '__return_true',
		)
	);
	register_rest_route(
		'odr-rruff-cifviewer/v1',
		'/symmetry/record/(?P<uuid>[0-9a-fA-F]{1,64})',
		array(
			'methods'             => 'GET',
			'callback'            => 'cif_viewer_rest_symmetry_record',
			'permission_callback' => '__return_true',
		)
	);
}
add_action( 'rest_api_init', 'cif_viewer_register_rest_routes' );

function cif_viewer_register_settings() {
	register_setting(
		'cif_viewer_settings',
		'cif_viewer_api_token',
		array(
			'type'              => 'string',
			'sanitize_callback' => 'sanitize_text_field',
			'default'           => '',
		)
	);
}
add_action( 'admin_init', 'cif_viewer_register_settings' );

function cif_viewer_add_settings_page() {
	add_options_page( 'CIF Viewer', 'CIF Viewer', 'manage_options', 'cif-viewer', 'cif_viewer_render_settings_page' );
}
add_action( 'admin_menu', 'cif_viewer_add_settings_page' );

function cif_viewer_render_settings_page() {
	?>
	<div class="wrap">
		<h1>CIF Viewer Settings</h1>
		<form method="post" action="options.php">
			<?php settings_fields( 'cif_viewer_settings' ); ?>
			<table class="form-table">
				<tr>
					<th scope="row"><label for="cif_viewer_api_token">AMCSD API Token</label></th>
					<td>
						<input type="password" id="cif_viewer_api_token" name="cif_viewer_api_token" value="<?php echo esc_attr( get_option( 'cif_viewer_api_token', '' ) ); ?>" size="60">
						<p class="description">Optional fallback. Normally the token is generated from the username / password in the .env file; this is only used when those aren't set.</p>
					</td>
				</tr>
			</table>
			<?php submit_button(); ?>
		</form>
	</div>
	<?php
}

// A fixed version string means the enqueued URL (style.css?ver=1.0.0) never
// changes between edits, so browsers/caching plugins keep serving the old file
// after every update - use the file's own mtime instead so it always bumps.
function cif_viewer_asset_version( $relative_path ) {
	$full_path = plugin_dir_path( __FILE__ ) . $relative_path;
	return file_exists( $full_path ) ? (string) filemtime( $full_path ) : CIF_VIEWER_VERSION;
}

function cif_viewer_register_assets() {
	wp_register_style( 'cif-viewer-style', CIF_VIEWER_URL . 'assets/style.css', array(), cif_viewer_asset_version( 'assets/style.css' ) );
	wp_register_script( 'cif-viewer-spacegroups', CIF_VIEWER_URL . 'assets/spacegroups.js', array(), cif_viewer_asset_version( 'assets/spacegroups.js' ), true );
	wp_register_script( 'cif-viewer-submit', CIF_VIEWER_URL . 'assets/submit.js', array(), cif_viewer_asset_version( 'assets/submit.js' ), true );
	wp_register_script( 'cif-viewer-symmetry', CIF_VIEWER_URL . 'assets/symmetry.js', array(), cif_viewer_asset_version( 'assets/symmetry.js' ), true );
	wp_register_script( 'cif-viewer-spacegroupdata', CIF_VIEWER_URL . 'assets/spacegroupdata.js', array(), cif_viewer_asset_version( 'assets/spacegroupdata.js' ), true );
	wp_register_script( 'cif-viewer-unitcell', CIF_VIEWER_URL . 'assets/unitcell.js', array(), cif_viewer_asset_version( 'assets/unitcell.js' ), true );
	wp_register_script( 'cif-viewer-cif', CIF_VIEWER_URL . 'assets/cif.js', array( 'cif-viewer-spacegroups', 'cif-viewer-symmetry', 'cif-viewer-spacegroupdata' ), cif_viewer_asset_version( 'assets/cif.js' ), true );
	wp_register_script( 'cif-viewer-app', CIF_VIEWER_URL . 'assets/app.js', array( 'cif-viewer-spacegroups', 'cif-viewer-submit', 'cif-viewer-symmetry', 'cif-viewer-spacegroupdata', 'cif-viewer-unitcell', 'cif-viewer-cif' ), cif_viewer_asset_version( 'assets/app.js' ), true );
	wp_register_script( 'cif-viewer-geometry', CIF_VIEWER_URL . 'assets/geometry.js', array(), cif_viewer_asset_version( 'assets/geometry.js' ), true );
	wp_register_script( 'cif-viewer-amc2cif', CIF_VIEWER_URL . 'assets/amc2cif.js', array( 'cif-viewer-spacegroups', 'cif-viewer-symmetry', 'cif-viewer-spacegroupdata', 'cif-viewer-unitcell', 'cif-viewer-geometry' ), cif_viewer_asset_version( 'assets/amc2cif.js' ), true );
	wp_register_script( 'cif-viewer-amc2cif-ui', CIF_VIEWER_URL . 'assets/amc2cif-ui.js', array( 'cif-viewer-app', 'cif-viewer-amc2cif' ), cif_viewer_asset_version( 'assets/amc2cif-ui.js' ), true );
	wp_register_script( 'cif-viewer-table2amc', CIF_VIEWER_URL . 'assets/table2amc.js', array( 'cif-viewer-app', 'cif-viewer-amc2cif' ), cif_viewer_asset_version( 'assets/table2amc.js' ), true );
	wp_register_style( 'cif-viewer-metrics', CIF_VIEWER_URL . 'assets/metrics.css', array( 'cif-viewer-style' ), cif_viewer_asset_version( 'assets/metrics.css' ) );
	wp_register_script( 'cif-viewer-bond-lengths', CIF_VIEWER_URL . 'assets/bond-lengths.js', array(), cif_viewer_asset_version( 'assets/bond-lengths.js' ), true );
	wp_register_script( 'cif-viewer-metrics', CIF_VIEWER_URL . 'assets/metrics-page.js', array( 'cif-viewer-app', 'cif-viewer-bond-lengths' ), cif_viewer_asset_version( 'assets/metrics-page.js' ), true );
	wp_register_style( 'cif-viewer-symmetry-page', CIF_VIEWER_URL . 'assets/symmetry.css', array( 'cif-viewer-style' ), cif_viewer_asset_version( 'assets/symmetry.css' ) );
	wp_register_script( 'cif-viewer-symmetry-page', CIF_VIEWER_URL . 'assets/symmetry-page.js', array( 'cif-viewer-cif' ), cif_viewer_asset_version( 'assets/symmetry-page.js' ), true );
}
add_action( 'wp_enqueue_scripts', 'cif_viewer_register_assets' );

function cif_viewer_shortcode() {
	wp_enqueue_style( 'cif-viewer-style' );
	wp_enqueue_style( 'cif-viewer-metrics' );
	wp_enqueue_script( 'cif-viewer-spacegroups' );
	wp_enqueue_script( 'cif-viewer-submit' );
	wp_enqueue_script( 'cif-viewer-app' );
	wp_enqueue_script( 'cif-viewer-amc2cif' );
	wp_enqueue_script( 'cif-viewer-amc2cif-ui' );
	wp_enqueue_script( 'cif-viewer-table2amc' );
	wp_enqueue_script( 'cif-viewer-metrics' );

	// The token stays on the server: the browser fetches records through the
	// plugin's REST route (see cif_viewer_rest_record) instead of the API.
	$config = array(
		'recordProxyUrl' => rest_url( 'odr-rruff-cifviewer/v1/record/' ),
		'fileProxyUrl'   => rest_url( 'odr-rruff-cifviewer/v1/file/' ),
		'minimalCifUrl'  => rest_url( 'odr-rruff-cifviewer/v1/minimal-cif' ),
		'amcFileUrl'     => rest_url( 'odr-rruff-cifviewer/v1/amc-file' ),
		'mineralsUrl'    => rest_url( 'odr-rruff-cifviewer/v1/minerals' ),
		'referenceUrl'   => rest_url( 'odr-rruff-cifviewer/v1/reference/' ),
		'newAmcRecordUrl' => rest_url( 'odr-rruff-cifviewer/v1/new-amc-record' ),
		'restNonce'      => wp_create_nonce( 'wp_rest' ),
		// The metrics view's data (scripts/metrics.js), put in the plugin's data/ folder.
		'metricsUrl'     => CIF_VIEWER_URL . 'data/metrics.json',
		// The net charges for the metrics view's Charge balance tab (scripts/net_charge.mjs), committed.
		'netChargeUrl'   => CIF_VIEWER_URL . 'data/net_charge.json',
		// The distance histograms for its Interatomic distances tab (scripts/distance_histograms.js), committed.
		'bondLengthsUrl'      => CIF_VIEWER_URL . 'data/bond_lengths.json',
		// Each element's atom pairs for its Explore table (distance_histograms.js --pairs), the folder.
		'bondPairsUrl'        => CIF_VIEWER_URL . 'data/bond_pairs/',
	);
	wp_localize_script( 'cif-viewer-app', 'odrRruffCifViewer', $config );

	ob_start();
	?>
	<div class="cif-viewer-app">
		<div class="cif-viewer-nav"><button id="viewToggle" class="cif-viewer-btn" type="button">CIF and AMC Metrics &rarr;</button></div>

		<div id="converterView">
			<h1>AMCSD Toolkit</h1>

			<div id="panel">
				<div id="apiSection" hidden>
					<h3>AMCSD Record</h3>
					<div id="apiStatus"></div>
				</div>

				<div id="output">
					<h3>CIF &rarr; AMC</h3>
					<label class="drop-zone">
					  <input type="file" id="fileInput" accept=".cif,text/plain">
					  <span class="drop-zone-prompt">Drag &amp; drop a .cif file here, or <span class="drop-zone-link">choose a file</span></span>
					  <span class="drop-zone-file"></span>
					</label>
					<div id="cifSourceSwitch" class="source-switch" hidden>
						<label for="cifSource">CIF from the record</label>
						<select id="cifSource">
							<option value="original">Original CIF</option>
							<option value="minimal">Minimal CIF</option>
							<option value="file" hidden disabled>Dropped file</option>
						</select>
					</div>
					<div class="new-header">
						<label class="new-header-toggle"><input type="checkbox" id="newHeaderToggle"> New header: this CIF isn&#039;t from the record&#039;s paper</label>
						<div id="newHeaderFields" class="new-header-fields" hidden>
							<label for="newHeaderName">Mineral</label><input id="newHeaderName" type="text" spellcheck="false">
							<label for="newHeaderAuthors">Authors</label><input id="newHeaderAuthors" type="text" spellcheck="false" placeholder="Smith J, Jones A">
							<label for="newHeaderJournal">Journal</label><input id="newHeaderJournal" type="text" spellcheck="false" placeholder="American Mineralogist 85 (2000) 1-10">
							<label for="newHeaderTitle">Title</label><textarea id="newHeaderTitle" rows="2" spellcheck="false"></textarea>
							<label for="newHeaderLocality">Locality</label><input id="newHeaderLocality" type="text" spellcheck="false">
						</div>
					</div>
					<div id="cifToAmcStatus"></div>
					<textarea id="amcHeaderOutput" readonly rows="1"></textarea>
					<button id="copyHeaderBtn" class="cif-viewer-btn" type="button">Copy</button>
					<button id="editHeaderBtn" data-edits="amcHeaderOutput" class="cif-viewer-btn" type="button">Edit</button>
					<button id="sendHeaderBtn" class="cif-viewer-btn" type="button" disabled>Send to AMC File</button>
					<div id="sendHeaderStatus"></div>
				</div>

				<div id="metricTensorSection" hidden>
					<h3>G-Matrix</h3>
					<div id="metricTensorOutput"></div>
					<p id="cellVolumeDisplay"></p>
					<button id="sendGMatrixBtn" hidden class="cif-viewer-btn" type="button">Send</button>
					<div id="sendGMatrixStatus" hidden></div>
				</div>

				<div id="amcToCifSection">
					<h3>AMC &rarr; CIF</h3>
					<label class="drop-zone">
					  <input type="file" id="amcFileInput" accept=".amc,text/plain">
					  <span class="drop-zone-prompt">Drag &amp; drop a .amc file here, or <span class="drop-zone-link">choose a file</span></span>
					  <span class="drop-zone-file"></span>
					</label>
					<div id="amcToCifStatus"></div>
					<button id="copyAmcToCifBtn" class="cif-viewer-btn" type="button">Copy</button>
					<button id="editAmcToCifBtn" data-edits="amcToCifOutput" class="cif-viewer-btn" type="button">Edit</button>
					<textarea id="amcToCifOutput" readonly rows="1"></textarea>
					<button id="sendAmcToCifBtn" class="cif-viewer-btn" type="button" disabled>Send to Minimal CIF</button>
					<div id="sendAmcToCifStatus"></div>
				</div>

				<?php if ( is_user_logged_in() ) : ?>
				<div id="geometrySection" hidden>
					<h3>Geometry</h3>
					<div class="source-switch">
						<label for="geometryCutoff">Atoms within (&Aring;)</label>
						<input type="number" id="geometryCutoff" value="4.0" min="0.1" max="10" step="0.1">
					</div>
					<div id="geometryStatus"></div>
					<button id="copyGeometryBtn" class="cif-viewer-btn" type="button">Copy</button>
					<textarea id="geometryOutput" readonly rows="1" wrap="off"></textarea>
				</div>
				<?php endif; ?>

				<div id="tableToAmcSection">
					<h3>Paper Table &rarr; AMC</h3>
					<p class="table-intro">Fill in the fields from top to bottom, in the order they go into the AMC file, which is built below as you type. Fields are filled from the record loaded with ?UUID=, and change nothing in it. Save as new record, below the AMC, puts the AMC into a new AMCSD record.</p>

					<div class="table-card">
						<div class="table-card-head"><label for="tableNameInput">Name</label></div>
						<input type="text" id="tableNameInput" spellcheck="false" placeholder="Mineral or chemical name" list="tableMineralList" autocomplete="off">
						<datalist id="tableMineralList"></datalist>
						<p id="tableNameHint" class="table-hint"></p>
					</div>

					<div class="table-card">
						<div class="table-card-head"><span class="table-card-title">Reference</span></div>
						<label class="table-sublabel" for="tableReferenceIdInput">Reference ID</label>
						<div class="table-inline">
							<input type="text" id="tableReferenceIdInput" spellcheck="false" placeholder="26357" inputmode="numeric">
							<button id="tableReferenceLookupBtn" class="cif-viewer-btn" type="button">Look up</button>
						</div>
						<p id="tableReferenceStatus" class="table-hint"></p>
						<label class="table-sublabel" for="tableAuthorsInput">Authors</label>
						<input type="text" id="tableAuthorsInput" spellcheck="false" placeholder="Smith J, Jones A">
						<label class="table-sublabel" for="tableJournalInput">Journal, volume, year, pages</label>
						<input type="text" id="tableJournalInput" spellcheck="false" placeholder="American Mineralogist 85 (2000) 1-10">
						<label class="table-sublabel" for="tableTitleInput">Title</label>
						<textarea id="tableTitleInput" rows="2" spellcheck="false" placeholder="Title of the paper"></textarea>
					</div>

					<div class="table-card">
						<div class="table-card-head">
							<label for="tableExtraInput">Other lines</label>
							<span class="table-optional">optional</span>
						</div>
						<textarea id="tableExtraInput" rows="2" spellcheck="false" placeholder="Sample: ...&#10;P = 2.5 GPa, T = 300 K"></textarea>
						<p class="table-hint">Notes, sample IDs, pressure, temperature: each line goes into the header as typed, after the title.</p>
					</div>

					<div class="table-card">
						<div class="table-card-head">
							<label for="tableLocalityInput">Locality</label>
							<span class="table-optional">optional</span>
						</div>
						<input type="text" id="tableLocalityInput" spellcheck="false" placeholder="Allumiere, Italy">
					</div>

					<div class="table-card">
						<div class="table-card-head">
							<label for="tableCodeInput">AMCSD code</label>
						</div>
						<label class="table-check"><input type="checkbox" id="tableNewRecordToggle"> New record: it gets the next AMCSD code when it is saved</label>
						<input type="text" id="tableCodeInput" spellcheck="false" placeholder="0012345">
						<p class="table-hint">Fill in the code of the record being rewritten, or tick New record for one that has none yet. A new record's code is only taken when Save as new record is clicked, below the AMC, so nothing is used up before then.</p>
					</div>

					<div class="table-card">
						<div class="table-card-head"><label for="tableCellInput">Cell parameters and space group</label></div>
						<textarea id="tableCellInput" rows="2" spellcheck="false" placeholder="17.158 9.7573 9.3228 90 90 90 Cccm"></textarea>
						<ul id="tableCellCheck" class="table-checks"></ul>
						<p class="table-hint">a b c alpha beta gamma space group (four numbers are a b &beta;). For a shifted origin, star the space group (*Fd-3m) and put the shift on the next line. Several datasets: one line each, starting with the dataset's title; a line with only a space group sets it for all. Each space group is checked against the space group list.</p>
					</div>

					<div class="table-card">
						<div class="table-card-head"><label for="tableInput">Atom table</label></div>
						<textarea id="tableInput" rows="4" spellcheck="false" placeholder="Paste the table of atoms: a label, then x y z and the rest of its values on each line.&#10;M  3375(1)  0  2500  8(1)&#10;Al11  2500  2500  2501(1)  8(1)"></textarea>
						<p id="tableHeaderStatus" class="table-hint"></p>
						<div id="tableGrid" class="table-grid-wrap"></div>
						<p class="table-hint">Pick what each column holds above it (or leave it out), and fix cells in place: a cell that doesn't read as a number is red, and an emptied cell is removed. Several datasets can go in at once, each under its own title line.</p>
					</div>

					<div class="table-card">
						<div class="table-card-head">
							<label for="tableAnisoInput">Anisotropic table</label>
							<span class="table-optional">when the paper prints it separately</span>
						</div>
						<textarea id="tableAnisoInput" rows="3" spellcheck="false" placeholder="M  7(1)  7(1)  10(1)  0  0  0"></textarea>
						<p id="tableAnisoHeaderStatus" class="table-hint"></p>
						<div id="tableAnisoGrid" class="table-grid-wrap"></div>
						<p class="table-hint">The U(i,j) rows, matched to the atom table by label. Set the column order above to the paper's (e.g. U11 U22 U33 U23 U13 U12).</p>
					</div>

					<div class="table-card">
						<div class="table-card-head">
							<label for="tableSiteInput">Site occupancies</label>
							<span class="table-optional">optional</span>
						</div>
						<textarea id="tableSiteInput" rows="2" spellcheck="false" placeholder="T1 Si.85 Al.15&#10;M1 Li.35 Al.10 Fe2+.07 &#9633;.55"></textarea>
						<p class="table-hint">What each site holds, from the paper's chemistry and text. Each site becomes one row per element.</p>
					</div>

					<details class="table-options">
						<summary>Scale factors <span class="table-hint">set automatically for values with decimal points and for &beta;</span></summary>
						<div class="table-scales">
							<label>Coordinates &times; 10^<input type="number" id="tableXyzPower" value="4" min="0" max="9"></label>
							<label>Isotropic &times; 10^<input type="number" id="tableIsoPower" value="3" min="0" max="9"></label>
							<label>Anisotropic &times; 10^<input type="number" id="tableAnisoPower" value="3" min="0" max="9"></label>
							<label><input type="checkbox" id="tableHexagonal"> Hexagonal or rhombohedral cell (when no cell is given)</label>
						</div>
					</details>

					<div class="table-result">
						<div class="table-result-head">
							<span class="table-result-title">AMC</span>
							<div class="table-result-buttons">
								<button id="copyTableToAmcBtn" class="cif-viewer-btn" type="button">Copy</button>
								<button id="downloadTableToAmcBtn" class="cif-viewer-btn" type="button">Download</button>
								<button id="editTableToAmcBtn" data-edits="tableToAmcOutput" class="cif-viewer-btn" type="button">Edit</button>
								<button id="discardTableToAmcEditsBtn" class="cif-viewer-btn" type="button" hidden>Discard edits</button>
							</div>
						</div>
						<div id="tableFormula" class="table-formula"></div>
						<div id="tableToAmcStatus" class="table-notes"></div>
						<textarea id="tableToAmcOutput" readonly rows="1"></textarea>
						<div id="tableSaveBox" class="table-save">
							<button id="saveTableToAmcRecordBtn" class="cif-viewer-btn" type="button">Save as new record</button>
							<label class="table-check"><input type="checkbox" id="tableKeepPrivate"> Keep it private (hidden on AMCSD until made public in ODR)</label>
							<p id="tableSaveStatus" class="table-hint"></p>
						</div>
						<div id="tableSendBox" class="table-save" hidden>
							<button id="sendTableToAmcBtn" class="cif-viewer-btn" type="button" disabled>Send to AMC File</button>
							<p id="sendTableToAmcStatus" class="table-hint"></p>
						</div>
					</div>
				</div>

				<div id="unitCellSection" hidden>
					<h3>Unit Cell Atoms</h3>
					<div id="unitCellStatus"></div>
					<button id="copyUnitCellBtn" class="cif-viewer-btn" type="button">Copy</button>
					<button id="editUnitCellBtn" data-edits="unitCellOutput" class="cif-viewer-btn" type="button">Edit</button>
					<textarea id="unitCellOutput" readonly rows="1"></textarea>
				</div>

				<div id="citationSection">
					<h3>Format Citation</h3>
					<p>Paste a citation like: Authors (Year) Title. Journal Volume, Pages</p>
					<textarea id="citationInput" rows="1"></textarea>
					<button id="formatCitationBtn" class="cif-viewer-btn" type="button">Format</button>
					<button id="copyCitationBtn" class="cif-viewer-btn" type="button">Copy</button>
					<button id="editCitationBtn" data-edits="citationOutput" class="cif-viewer-btn" type="button">Edit</button>
					<div id="citationStatus"></div>
					<textarea id="citationOutput" readonly rows="1"></textarea>
				</div>
			</div>
		</div>

		<div id="metricsView" hidden>
			<h1>CIF and AMC Metrics</h1>
			<p id="metricsSource"></p>

			<div id="metricsLoadPanel" hidden>
				<p>Choose JSON file</p>
				<input type="file" id="metricsFile" accept=".json">
			</div>

			<div id="metricsSummary"></div>

			<div id="metricsExplorer" hidden>
				<h2>Explore the data</h2>
				<div id="metricsControls">
					<input type="search" id="metricsSearch" placeholder="Search name, id, formula, space group">
					<select id="metricsFilter"></select>
					<button id="metricsClearFilter" class="cif-viewer-btn" type="button">Show all</button>
					<button id="metricsDownloadCsv" class="cif-viewer-btn" type="button">Download CSV</button>
				</div>
				<p id="metricsResultCount"></p>
				<div id="metricsTableWrap"><table id="metricsTable"><thead></thead><tbody></tbody></table></div>
				<div id="metricsPager">
					<button id="metricsPrevPage" class="cif-viewer-btn" type="button">Previous</button>
					<span id="metricsPageInfo"></span>
					<button id="metricsNextPage" class="cif-viewer-btn" type="button">Next</button>
				</div>
			</div>

			<dialog id="metricsDetail">
				<form method="dialog"><button class="close cif-viewer-btn">Close</button></form>
				<h3 id="metricsDetailTitle"></h3>
				<table id="metricsDetailTable"></table>
			</dialog>
		</div>
	</div>
	<?php
	return ob_get_clean();
}
add_shortcode( 'odr_rruff_cifviewer', 'cif_viewer_shortcode' );

// The symmetry page: every space group, or with ?UUID=<record uuid> one group's
// symmetry operators (assets/symmetry-page.js fills it in).
function cif_viewer_symmetry_shortcode() {
	wp_enqueue_style( 'cif-viewer-style' );
	wp_enqueue_style( 'cif-viewer-symmetry-page' );
	wp_enqueue_script( 'cif-viewer-symmetry-page' );
	wp_localize_script(
		'cif-viewer-symmetry-page',
		'odrRruffSymmetry',
		array(
			'indexUrl'  => rest_url( 'odr-rruff-cifviewer/v1/symmetry' ),
			'recordUrl' => rest_url( 'odr-rruff-cifviewer/v1/symmetry/record/' ),
			// ?UUID= of an AMCSD record: the record and its CIFs, to find its space group.
			'amcsdRecordUrl' => rest_url( 'odr-rruff-cifviewer/v1/record/' ),
			'fileUrl'   => rest_url( 'odr-rruff-cifviewer/v1/file/' ),
			'restNonce' => wp_create_nonce( 'wp_rest' ),
		)
	);
	return '<div class="cif-viewer-app"><div id="symmetryView"></div></div>';
}
add_shortcode( 'odr_rruff_symmetry', 'cif_viewer_symmetry_shortcode' );
