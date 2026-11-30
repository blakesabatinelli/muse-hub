package home.musehub

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.util.Log
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * The Bluetooth LE side of Muse pairing: the same GATT service the SDK's
 * Linux client exposes through BlueZ. The Muse app writes commands to RX and
 * the device notifies answers on TX. The protocol itself lives in Python.
 */
@SuppressLint("MissingPermission")
class BlePeripheral(
    private val context: Context,
    private val onWrite: (ByteArray) -> Unit,
    private val onEvent: (name: String, detail: String) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager?
    private var server: BluetoothGattServer? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var tx: BluetoothGattCharacteristic? = null
    @Volatile private var device: BluetoothDevice? = null
    @Volatile private var mtu = DEFAULT_MTU
    private var savedName: String? = null
    private val notifySlot = Semaphore(1)
    private val longWrites = HashMap<String, ByteArrayOutputStream>()

    fun mtu(): Int = mtu

    fun open(name: String) {
        main.post {
            try {
                openNow(name)
            } catch (e: SecurityException) {
                fail("Bluetooth permission is missing.")
            } catch (e: RuntimeException) {
                Log.e(TAG, "open failed", e)
                fail("Bluetooth could not start.")
            }
        }
    }

    private fun fail(detail: String) {
        closeNow()
        onEvent("failed", detail)
    }

    private fun openNow(name: String) {
        closeNow()
        val adapter: BluetoothAdapter? = manager?.adapter
        if (manager == null || adapter == null) {
            fail("This tablet has no Bluetooth.")
            return
        }
        if (!adapter.isEnabled) {
            fail("Bluetooth is off. Turn it on in the tablet's settings and try again.")
            return
        }
        val le = adapter.bluetoothLeAdvertiser
        if (le == null) {
            fail("This tablet's Bluetooth cannot advertise. Use Import pairing instead (see docs/SETUP.md).")
            return
        }
        // The Muse app reads the GAP name as well as the advertised one.
        savedName = adapter.name
        adapter.setName(name)

        val gatt = manager.openGattServer(context, callback)
        if (gatt == null) {
            fail("Bluetooth could not open a GATT server.")
            return
        }
        server = gatt
        val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        val rx = BluetoothGattCharacteristic(
            RX_UUID,
            BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
            BluetoothGattCharacteristic.PERMISSION_WRITE)
        val notify = BluetoothGattCharacteristic(
            TX_UUID,
            BluetoothGattCharacteristic.PROPERTY_READ or BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_READ)
        notify.addDescriptor(BluetoothGattDescriptor(
            CCCD_UUID, BluetoothGattDescriptor.PERMISSION_READ or BluetoothGattDescriptor.PERMISSION_WRITE))
        service.addCharacteristic(rx)
        service.addCharacteristic(notify)
        tx = notify
        gatt.addService(service)

        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
            .setConnectable(true)
            .setTimeout(0)
            .build()
        // 31 bytes fit the 128-bit service UUID and the "not paired" flag; the
        // name goes in the scan response.
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .addServiceUuid(ParcelUuid(SERVICE_UUID))
            .addManufacturerData(PAIRED_FLAG_COMPANY_ID, byteArrayOf(0))
            .build()
        val scanResponse = AdvertiseData.Builder().setIncludeDeviceName(true).build()
        advertiser = le
        le.startAdvertising(settings, data, scanResponse, advertiseCallback)
    }

    /** Called from the core's pairing thread; blocks until the stack accepts the packet. */
    fun send(packet: ByteArray) {
        val target = device ?: return
        val characteristic = tx ?: return
        val gatt = server ?: return
        if (!notifySlot.tryAcquire(2, TimeUnit.SECONDS)) {
            Log.w(TAG, "previous notification never completed")
        }
        try {
            @Suppress("DEPRECATION")
            characteristic.setValue(packet)
            @Suppress("DEPRECATION")
            if (!gatt.notifyCharacteristicChanged(target, characteristic, false)) {
                notifySlot.release()
            }
        } catch (e: RuntimeException) {
            notifySlot.release()
            Log.w(TAG, "notify failed: $e")
        }
    }

    fun disconnect(delayMs: Int) {
        main.postDelayed({
            val target = device
            if (target != null) {
                try {
                    server?.cancelConnection(target)
                } catch (e: RuntimeException) {
                    Log.w(TAG, "disconnect failed: $e")
                }
            }
        }, delayMs.toLong())
    }

    fun close() {
        main.post { closeNow() }
    }

    private fun closeNow() {
        try {
            advertiser?.stopAdvertising(advertiseCallback)
        } catch (e: RuntimeException) {
            Log.w(TAG, "stop advertising failed: $e")
        }
        advertiser = null
        try {
            server?.close()
        } catch (e: RuntimeException) {
            Log.w(TAG, "closing GATT server failed: $e")
        }
        server = null
        tx = null
        device = null
        mtu = DEFAULT_MTU
        longWrites.clear()
        if (notifySlot.availablePermits() == 0) notifySlot.release()
        val previous = savedName
        savedName = null
        if (previous != null) {
            try {
                manager?.adapter?.setName(previous)
            } catch (e: RuntimeException) {
                Log.w(TAG, "could not restore the Bluetooth name: $e")
            }
        }
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartFailure(errorCode: Int) {
            Log.e(TAG, "advertising failed: $errorCode")
            main.post {
                fail(
                    if (errorCode == AdvertiseCallback.ADVERTISE_FAILED_FEATURE_UNSUPPORTED)
                        "This tablet's Bluetooth cannot advertise. Use Import pairing instead (see docs/SETUP.md)."
                    else "Bluetooth advertising failed (code $errorCode).")
            }
        }
    }

    private val callback = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(target: BluetoothDevice, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                if (device == null) {
                    device = target
                    onEvent("connected", "")
                }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED && target == device) {
                device = null
                mtu = DEFAULT_MTU
                longWrites.clear()
                if (notifySlot.availablePermits() == 0) notifySlot.release()
                onEvent("disconnected", "")
            }
        }

        override fun onMtuChanged(target: BluetoothDevice, newMtu: Int) {
            if (target == device) mtu = newMtu
            Log.i(TAG, "packet size agreed with the phone: $newMtu")
        }

        override fun onCharacteristicWriteRequest(
            target: BluetoothDevice, requestId: Int, characteristic: BluetoothGattCharacteristic,
            preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray?,
        ) {
            val accepted = characteristic.uuid == RX_UUID && target == device && value != null
            // Sizes only, never contents: enough to tell "the phone sent nothing" from "it sent and it was lost here".
            Log.i(TAG, "write from the phone: ${value?.size ?: -1} bytes at $offset, long=$preparedWrite, accepted=$accepted")
            if (accepted && preparedWrite) {
                val buffer = longWrites.getOrPut(target.address) { ByteArrayOutputStream() }
                if (buffer.size() == offset && buffer.size() + value!!.size <= MAX_LONG_WRITE) {
                    buffer.write(value)
                } else {
                    longWrites.remove(target.address)
                }
            }
            if (responseNeeded) {
                server?.sendResponse(
                    target, requestId,
                    if (accepted) BluetoothGatt.GATT_SUCCESS else BluetoothGatt.GATT_WRITE_NOT_PERMITTED,
                    offset, value)
            }
            if (accepted && !preparedWrite) onWrite(value!!)
        }

        override fun onExecuteWrite(target: BluetoothDevice, requestId: Int, execute: Boolean) {
            val buffer = longWrites.remove(target.address)
            Log.i(TAG, "long write finished: ${buffer?.size() ?: -1} bytes, execute=$execute")
            server?.sendResponse(target, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
            if (execute && buffer != null && target == device) onWrite(buffer.toByteArray())
        }

        override fun onCharacteristicReadRequest(
            target: BluetoothDevice, requestId: Int, offset: Int, characteristic: BluetoothGattCharacteristic,
        ) {
            server?.sendResponse(target, requestId, BluetoothGatt.GATT_SUCCESS, offset, ByteArray(0))
        }

        override fun onDescriptorReadRequest(
            target: BluetoothDevice, requestId: Int, offset: Int, descriptor: BluetoothGattDescriptor,
        ) {
            server?.sendResponse(
                target, requestId, BluetoothGatt.GATT_SUCCESS, offset,
                BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
        }

        override fun onDescriptorWriteRequest(
            target: BluetoothDevice, requestId: Int, descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean, responseNeeded: Boolean, offset: Int, value: ByteArray?,
        ) {
            if (responseNeeded) {
                server?.sendResponse(target, requestId, BluetoothGatt.GATT_SUCCESS, offset, value)
            }
        }

        override fun onNotificationSent(target: BluetoothDevice, status: Int) {
            if (notifySlot.availablePermits() == 0) notifySlot.release()
        }
    }

    companion object {
        private const val TAG = "HubBle"
        // The values musegadget/ble_server.py uses.
        val SERVICE_UUID: UUID = UUID.fromString("7fdd3d1c-38ea-46cf-8b46-314ecf5f240c")
        val RX_UUID: UUID = UUID.fromString("4d593029-28a2-4a6e-a1f0-3c2d5e8f9b01")
        val TX_UUID: UUID = UUID.fromString("d75dc4ca-7b2b-4e9c-8f0a-1d2e3f4a5b6c")
        val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        private const val PAIRED_FLAG_COMPANY_ID = 0xFFFF
        private const val DEFAULT_MTU = 23
        private const val MAX_LONG_WRITE = 8192
    }
}
