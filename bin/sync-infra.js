#!/usr/bin/env node

import 'dotenv/config'
import { syncInfrastructure } from '../api/agents.js'

await syncInfrastructure()
