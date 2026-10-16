#!/usr/bin/env node

import 'dotenv/config'
import { syncInfrastructure } from '../agents.js'

await syncInfrastructure()
