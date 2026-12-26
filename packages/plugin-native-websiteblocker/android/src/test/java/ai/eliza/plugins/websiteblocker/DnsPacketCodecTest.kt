package ai.eliza.plugins.websiteblocker

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class DnsPacketCodecTest {
    // Header (QDCOUNT=1, ARCOUNT=1) + question example.com A/IN + an EDNS0 OPT
    // additional record (root name, TYPE=41, UDP size 1232, TTL 0, RDLEN 0), as
    // stub resolvers normally send.
    private fun queryWithEdns(): ByteArray =
        byteArrayOf(
            0x12, 0x34, // ID
            0x01, 0x00, // flags: RD
            0x00, 0x01, // QDCOUNT
            0x00, 0x00, // ANCOUNT
            0x00, 0x00, // NSCOUNT
            0x00, 0x01, // ARCOUNT
            7, 'e'.code.toByte(), 'x'.code.toByte(), 'a'.code.toByte(),
            'm'.code.toByte(), 'p'.code.toByte(), 'l'.code.toByte(), 'e'.code.toByte(),
            3, 'c'.code.toByte(), 'o'.code.toByte(), 'm'.code.toByte(),
            0, // root label
            0x00, 0x01, // QTYPE A
            0x00, 0x01, // QCLASS IN
            0, // OPT root name
            0x00, 0x29, // TYPE 41
            0x04, 0xD0.toByte(), // UDP payload size 1232
            0x00, 0x00, 0x00, 0x00, // TTL
            0x00, 0x00, // RDLEN
        )

    @Test
    fun blockedResponseDropsAdditionalRecordsItDeclaresAbsent() {
        val query = queryWithEdns()
        val response = DnsPacketCodec.buildBlockedDnsResponse(query)

        // Header + question only: the 11 OPT bytes must not trail a header
        // that declares ARCOUNT = 0.
        assertEquals(query.size - 11, response.size)
        assertEquals(0x03, response[3].toInt() and 0x0F) // NXDOMAIN
        assertEquals(1, response[5].toInt()) // QDCOUNT
        assertEquals(0, response[11].toInt()) // ARCOUNT
        assertArrayEquals(query.copyOfRange(12, response.size), response.copyOfRange(12, response.size))
    }

    @Test
    fun serverFailureResponseDropsAdditionalRecordsItDeclaresAbsent() {
        val query = queryWithEdns()
        val response = DnsPacketCodec.buildServerFailureDnsResponse(query)

        assertEquals(query.size - 11, response.size)
        assertEquals(0x02, response[3].toInt() and 0x0F) // SERVFAIL
        assertEquals(0, response[11].toInt()) // ARCOUNT
    }

    @Test
    fun responseWithoutAdditionalRecordsKeepsItsSize() {
        val query = queryWithEdns().copyOf(queryWithEdns().size - 11)
        query[11] = 0 // ARCOUNT
        val response = DnsPacketCodec.buildBlockedDnsResponse(query)

        assertEquals(query.size, response.size)
        assertEquals(0x03, response[3].toInt() and 0x0F)
    }
}
