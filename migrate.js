import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import db from './db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.join(__dirname, 'migrations')

export async function runMigrations() {
	if (!fs.existsSync(migrationsDir)) {
		return
	}

	const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.js')).sort()

	for (const file of files) {
		const isApplied = db.prepare(`SELECT 1 FROM migrations WHERE name = ?`).get(file)
		if (!isApplied) {
			console.log(`Applying migration: ${file}`)
			try {
				db.exec('BEGIN TRANSACTION')
				const migrationPath = path.join(migrationsDir, file)
				const { up } = await import(migrationPath)
				await up(db)
				db.prepare(`INSERT OR IGNORE INTO migrations (name) VALUES (?)`).run(file)
				db.exec('COMMIT')
				console.log(`Migration ${file} applied successfully.`)
			} catch (err) {
				db.exec('ROLLBACK')
				console.error(`Error applying migration ${file}:`, err)
				process.exit(1)
			}
		}
	}
}
