import RpcEngine from 'rpc-engine'

class WebSocketRpc extends RpcEngine {
  constructor (opts = {}) {
    super(opts)
    for (var key in opts) {
      this[key] = opts[key]
    }
    this.pingInterval = this.pingInterval || 55000
    this.reconnectInterval = this.reconnectInterval || 7500
    this._onclose = this._onclose.bind(this)
    this._onopen = this._onopen.bind(this)
    this.connect = this.connect.bind(this)
  }

  connect () {
    this._disconnected = false
    if (this.socket && (this.socket.readyState === WebSocket.CONNECTING || this.socket.readyState === WebSocket.OPEN)) {
      return
    }
    this.socket = new WebSocket(this.url)
    this.socket.addEventListener('close', this._onclose)
    this.socket.addEventListener('error', this._onclose)
    this.socket.addEventListener('open', this._onopen)
  }

  disconnect () {
    this._disconnected = true
    clearInterval(this._pingInterval)
    clearTimeout(this._reconnectInterval)
    if (this.socket) {
      this.socket.removeEventListener('close', this._onclose)
      this.socket.removeEventListener('error', this._onclose)
      this.socket.close()
      this.socket = null
    }
  }

  _onopen () {
    clearInterval(this._reconnectInterval)
    this._pingInterval = setInterval(function () {
      this.call('ping')
    }.bind(this), this.pingInterval)
    this.socket.addEventListener('message', function (evt) {
      this.receive(evt.data)
    }.bind(this))
    if (this.onopen) {
      this.onopen()
    }
  }

  _onclose (evt) {
    this.socket?.removeEventListener('close', this._onclose)
    this.socket?.removeEventListener('error', this._onclose)
    clearInterval(this._pingInterval)
    if (evt?.code === 4401) {
      this._disconnected = true
    }
    if (!this._disconnected) {
      this._reconnectInterval = setTimeout(
        this.connect,
        this.reconnectInterval
      )
    }
    if (this.onclose) {
      this.onclose()
    }
  }

  send (message) {
    this.socket?.send(message)
  }
}

export default WebSocketRpc
